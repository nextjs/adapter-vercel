package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

func hash(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }
func (a *adapter) normalized(name string) string {
	base := str(a.Config["basePath"])
	if name == base && base != "/" {
		return join(base, "/index")
	}
	if name == "/" {
		return "/index"
	}
	return name
}

func (a *adapter) staticFiles() {
	outputs := arr(a.Outputs["staticFiles"])
	// Collect map entries serially; copying files is the concurrent work.
	overrides := obj(a.vercelConfig["overrides"])
	immutable := object{}
	for _, v := range outputs {
		o := obj(v)
		name := str(o["pathname"])
		if filepath.Ext(str(o["filePath"])) == ".html" {
			overrides[join("./", name+".html")] = object{"contentType": "text/html; charset=utf-8", "path": join("./", name)}
		}
		if truth(o["immutableHash"]) {
			immutable[name] = o["immutableHash"]
		}
	}
	a.parallel("static", outputs, func(o object) {
		suffix := ""
		if filepath.Ext(str(o["filePath"])) == ".html" {
			suffix = ".html"
		}
		dst := outputPath(filepath.Join(a.outputDir, "static"), str(o["pathname"])+suffix)
		a.ensureDir(filepath.Dir(dst))
		a.links.linkOnce(str(o["filePath"]), dst)
	})
	write(outputPath(filepath.Join(a.outputDir, "static"), join(str(a.Config["basePath"]), "_next/static/not-found.txt")), []byte("Not Found"))
	if len(immutable) > 0 {
		writeJSON(filepath.Join(a.outputDir, "immutable.json"), object{"version": 1, "hashes": immutable})
	}
}

type orderedJSONObject struct {
	keys   []string
	values map[string]any
}

func parseJSArrayIndex(key string) (uint32, bool) {
	if key == "" || (len(key) > 1 && key[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(key); i++ {
		if key[i] < '0' || key[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(key, 10, 64)
	if err != nil || n >= 0xffffffff {
		return 0, false
	}
	return uint32(n), true
}

func decodeOrderedJSON(d *json.Decoder) any {
	tok, err := d.Token()
	check(err)
	switch delim := tok.(type) {
	case json.Delim:
		switch delim {
		case '{':
			res := &orderedJSONObject{values: map[string]any{}}
			for d.More() {
				k, err := d.Token()
				check(err)
				key := k.(string)
				val := decodeOrderedJSON(d)
				if _, exists := res.values[key]; !exists {
					res.keys = append(res.keys, key)
				}
				res.values[key] = val
			}
			_, err := d.Token() // '}'
			check(err)
			return res
		case '[':
			arr := []any{}
			for d.More() {
				arr = append(arr, decodeOrderedJSON(d))
			}
			_, err := d.Token() // ']'
			check(err)
			return arr
		default:
			panic(fmt.Errorf("unexpected JSON delimiter %q", delim))
		}
	default:
		return tok
	}
}

func encodeJSJSON(b *bytes.Buffer, v any) {
	switch x := v.(type) {
	case *orderedJSONObject:
		type indexedKey struct {
			index uint32
			key   string
		}
		var indices []indexedKey
		var others []string
		for _, key := range x.keys {
			if idx, ok := parseJSArrayIndex(key); ok {
				indices = append(indices, indexedKey{idx, key})
			} else {
				others = append(others, key)
			}
		}
		sort.Slice(indices, func(i, j int) bool { return indices[i].index < indices[j].index })
		b.WriteByte('{')
		first := true
		for _, item := range indices {
			if !first {
				b.WriteByte(',')
			}
			first = false
			b.WriteString(jsonText(item.key))
			b.WriteByte(':')
			encodeJSJSON(b, x.values[item.key])
		}
		for _, key := range others {
			if !first {
				b.WriteByte(',')
			}
			first = false
			b.WriteString(jsonText(key))
			b.WriteByte(':')
			encodeJSJSON(b, x.values[key])
		}
		b.WriteByte('}')
	case []any:
		b.WriteByte('[')
		for i, item := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			encodeJSJSON(b, item)
		}
		b.WriteByte(']')
	default:
		b.WriteString(jsonText(v))
	}
}

// Preserve ECMAScript object key order and canonical number/string serialization
// when rewriting routes-manifest.json so its SHA-256 matches JSON.stringify.
func deterministicManifest(data []byte) []byte {
	d := json.NewDecoder(bytes.NewReader(data))
	root, ok := decodeOrderedJSON(d).(*orderedJSONObject)
	if !ok {
		panic("routes manifest must be an object")
	}
	if _, has := root.values["deploymentId"]; has {
		delete(root.values, "deploymentId")
		filtered := root.keys[:0]
		for _, key := range root.keys {
			if key != "deploymentId" {
				filtered = append(filtered, key)
			}
		}
		root.keys = filtered
	}
	for _, key := range []string{"headers", "onMatchHeaders"} {
		if _, has := root.values[key]; !has {
			root.keys = append(root.keys, key)
		}
		root.values[key] = []any{}
	}
	var b bytes.Buffer
	encodeJSJSON(&b, root)
	return b.Bytes()
}

// Match Node.js fs.readFile(..., 'utf8') maximal-subpart U+FFFD replacement.
func decodeUTF8Lossy(data []byte) []byte {
	if utf8.Valid(data) {
		return data
	}
	var out bytes.Buffer
	out.Grow(len(data))
	for i := 0; i < len(data); {
		b0 := data[i]
		if b0 < 0x80 {
			out.WriteByte(b0)
			i++
			continue
		}
		if r, size := utf8.DecodeRune(data[i:]); r != utf8.RuneError || size != 1 {
			out.Write(data[i : i+size])
			i += size
			continue
		}
		// Consume maximal valid prefix of an ill-formed UTF-8 sequence.
		advance := 1
		switch {
		case b0 >= 0xC2 && b0 <= 0xDF:
			advance = 1
		case b0 == 0xE0:
			if i+1 < len(data) && data[i+1] >= 0xA0 && data[i+1] <= 0xBF {
				advance = 2
			}
		case (b0 >= 0xE1 && b0 <= 0xEC) || (b0 >= 0xEE && b0 <= 0xEF):
			if i+1 < len(data) && data[i+1] >= 0x80 && data[i+1] <= 0xBF {
				advance = 2
			}
		case b0 == 0xED:
			if i+1 < len(data) && data[i+1] >= 0x80 && data[i+1] <= 0x9F {
				advance = 2
			}
		case b0 == 0xF0:
			if i+1 < len(data) && data[i+1] >= 0x90 && data[i+1] <= 0xBF {
				advance = 2
				if i+2 < len(data) && data[i+2] >= 0x80 && data[i+2] <= 0xBF {
					advance = 3
				}
			}
		case b0 >= 0xF1 && b0 <= 0xF3:
			if i+1 < len(data) && data[i+1] >= 0x80 && data[i+1] <= 0xBF {
				advance = 2
				if i+2 < len(data) && data[i+2] >= 0x80 && data[i+2] <= 0xBF {
					advance = 3
				}
			}
		case b0 == 0xF4:
			if i+1 < len(data) && data[i+1] >= 0x80 && data[i+1] <= 0x8F {
				advance = 2
				if i+2 < len(data) && data[i+2] >= 0x80 && data[i+2] <= 0xBF {
					advance = 3
				}
			}
		}
		out.WriteString("\uFFFD")
		i += advance
	}
	return out.Bytes()
}

func (a *adapter) fallbackJSON() string {
	var b strings.Builder
	b.WriteByte('{')
	for i, key := range a.fallbackOrder {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(jsonText(key))
		b.WriteByte(':')
		b.WriteString(jsonText(a.fallbacks[key]))
	}
	b.WriteByte('}')
	return b.String()
}

func (a *adapter) handler(middleware bool, envLoader string) []byte {
	name := "node-handler.template.js"
	if middleware {
		name = "middleware-handler.template.js"
	}
	source := string(read(filepath.Join(a.TemplatesDir, name)))
	config := a.ConfigJSON
	if config == "" {
		config = jsonText(a.Config)
	}
	replacer := strings.NewReplacer(
		jsonText("__GO_DIST_DIR__"), jsonText(rel(a.ProjectDir, a.DistDir)),
		jsonText("__GO_FALLBACKS__"), a.fallbackJSON(),
		jsonText("__GO_CONFIG__"), config,
		jsonText("__GO_BASE_PATH__"), jsonText(str(a.Config["basePath"])),
		jsonText("__GO_ENV_LOADER__"), jsonText(envLoader),
	)
	return []byte(replacer.Replace(source))
}

func (a *adapter) nodeOutputs(outputs []any, middleware bool) {
	if middleware && len(outputs) == 0 {
		return
	}
	manifestPath := filepath.Join(a.DistDir, "routes-manifest-deterministic.json")
	manifest := deterministicManifest(read(filepath.Join(a.DistDir, "routes-manifest.json")))
	manifestHash := hash(manifest)
	write(manifestPath, manifest)
	if len(outputs) == 0 {
		return
	}
	manifestRel := join(rel(a.RepoRoot, a.DistDir), "routes-manifest.json")
	projectRel := rel(a.RepoRoot, a.ProjectDir)
	envFiles, envHashes := object{}, object{}
	envLoader := ""
	for _, name := range []string{".env", ".env.local", ".env.production", ".env.production.local"} {
		p := filepath.Join(a.ProjectDir, name)
		if info, err := os.Lstat(p); err == nil && info.Mode().IsRegular() {
			key := join(projectRel, name)
			envFiles[key] = rel(a.RepoRoot, p)
			envHashes[key] = hash(read(p))
		}
	}
	if len(envFiles) > 0 {
		fmt.Fprintln(os.Stderr, "Detected .env file, it is strongly recommended to use Vercel's env handling instead")
		if a.NextEnvLoaderPath == "" {
			panic("Next.js env loader was not resolved by the adapter hook")
		}
		envLoader = rel(a.ProjectDir, a.NextEnvLoaderPath)
		p := rel(a.RepoRoot, a.NextEnvLoaderPath)
		envFiles[p] = p
		envHashes[p] = hash(read(a.NextEnvLoaderPath))
	}
	handler := a.handler(middleware, envLoader)
	handlerRel := join(projectRel, "___next_launcher.cjs")
	handlerHash := hash(handler)
	var pages404, pagesError object
	for _, v := range outputs {
		o := obj(v)
		switch str(o["pathname"]) {
		case join("/", str(a.Config["basePath"]), "/404"):
			pages404 = o
		case join("/", str(a.Config["basePath"]), "/_error"):
			pagesError = o
		}
	}
	notFound := pages404
	if notFound == nil {
		notFound = pagesError
	}
	defaults := nodeFunctionConfig{OperationType: "API", Handler: handlerRel, Runtime: a.NodeRuntime, SupportsMultiPayloads: true, SupportsResponseStreaming: true, ExperimentalAllowBundling: true, DisableFetchInstrumentation: a.DisableAutomaticFetchInstrumentation || os.Getenv("VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION") == "1", LauncherType: "Nodejs", UseWebAPI: middleware}
	defaults.Framework.Slug, defaults.Framework.Version = "nextjs", a.NextVersion
	apiPrefix := jsonText(defaults)
	defaults.OperationType = "PAGE"
	pagePrefix := jsonText(defaults)
	var configs functionConfigs
	a.parallelNodes(outputs, func(o object) {
		functionDir := outputPath(filepath.Join(a.outputDir, "functions"), a.normalized(str(o["pathname"]))+".func")
		mkdir(functionDir)
		files := a.metadata(o, true)
		hashes := a.metadata(o, false)
		hasHashes := o["assetsHashes"] != nil || o["assetHashMapId"] != nil
		p := rel(a.RepoRoot, str(o["filePath"]))
		files.set(p, p)
		if len(envFiles) > 0 {
			for name, value := range envFiles {
				files.set(name, str(value))
			}
		}
		if o["type"] == "PAGES" {
			if notFound != nil {
				a.eachMap(notFound, "assets", "assetMapId", func(name, source string) {
					files.set(name, a.relative(source))
				})
				p := rel(a.RepoRoot, str(notFound["filePath"]))
				files.set(p, p)
			}
		}
		files.set(manifestRel, rel(a.RepoRoot, manifestPath))
		if hasHashes {
			a.updateNodeHashes(o, &hashes, func(hashes *metadataMap) {
				for name, value := range envHashes {
					hashes.set(name, str(value))
				}
				if o["type"] == "PAGES" && notFound != nil {
					notFoundHashes := a.hashes(notFound)
					a.eachMap(notFound, "assets", "assetMapId", func(name, _ string) { hashes.setFrom(name, notFoundHashes) })
					hashes.setFrom(rel(a.RepoRoot, str(notFound["filePath"])), notFoundHashes)
				}
				hashes.set(manifestRel, manifestHash)
			})
		}
		handlerPath := outputPath(functionDir, handlerRel)
		if parent := filepath.Dir(handlerPath); parent != functionDir {
			mkdir(parent)
		}
		writeOnceInDirectory(handlerPath, handler)
		if hasHashes {
			a.updateNodeHashes(o, &hashes, func(hashes *metadataMap) { hashes.set(handlerRel, handlerHash) })
		}
		source := a.sourceFile(str(o["sourcePage"]))
		options := a.functionOptions(source, str(o["pathname"]))
		outputConfig := obj(o["config"])
		generated := a.generatedOptions(source, str(o["pathname"]))
		if len(generated) > 0 {
			if options == nil {
				options = make(object, len(generated)+1)
			}
			for key, value := range generated {
				options[key] = value
			}
		}
		duration := options["maxDuration"]
		if v := outputConfig["maxDuration"]; v != nil {
			duration = v
		}
		if v := generated["maxDuration"]; v != nil {
			duration = v
		}
		if duration != nil {
			if options == nil {
				options = make(object, 1)
			}
			options["maxDuration"] = duration
		}
		prefix := apiPrefix
		if o["type"] == "APP_PAGE" || o["type"] == "PAGES" {
			prefix = pagePrefix
		}
		prefix = nodeConfigPrefix(prefix, options, middleware, hasHashes)
		if hasHashes {
			a.snapshotNodeHashes(o, &hashes)
			configs.writePrefix(filepath.Join(functionDir, ".vc-config.json"), prefix, &files, &hashes, writeOnceInDirectory)
		} else {
			configs.writePrefix(filepath.Join(functionDir, ".vc-config.json"), prefix, &files, nil, writeOnceInDirectory)
		}
	})
}

func (a *adapter) sourceFile(page string) string {
	value, _ := a.sourceFiles.LoadOrStore(page, &sourceFileResult{})
	result := value.(*sourceFileResult)
	result.once.Do(func() { result.path = a.findSourceFile(page) })
	return result.path
}

type sourceFileResult struct {
	once sync.Once
	path string
}

func (a *adapter) findSourceFile(page string) string {
	extensions := stringsFrom(a.Config["pageExtensions"])
	if extensions == nil {
		extensions = []string{}
	}
	return sourceFile(a.ProjectDir, page, extensions, a.sourceTypes, a.sourceRoot == filepath.Join(a.ProjectDir, "src"), true, true)
}

func (a *adapter) generatedOptions(source, name string) object {
	step := strings.Contains(name, ".well-known/workflow/v1/step") || strings.Contains(name, "api/generated/steps")
	workflow := strings.Contains(name, ".well-known/workflow/v1/flow") || strings.Contains(name, "api/generated/workflows")
	if !step && !workflow {
		return nil
	}
	parent := filepath.Dir(source)
	if strings.HasSuffix(source, "/route.js") || strings.HasSuffix(source, "/route.ts") {
		parent = filepath.Dir(parent)
	}
	p := filepath.Join(a.ProjectDir, parent, "config.json")
	data, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var cfg object
	check(json.Unmarshal(data, &cfg))
	if step && cfg["steps"] != nil {
		return obj(cfg["steps"])
	}
	if workflow {
		return obj(cfg["workflows"])
	}
	return nil
}

func (a *adapter) functionOptions(source, name string) object {
	// Patterns retain user insertion order through the bridge, as the first match wins.
	for index, rule := range a.FunctionRules {
		matched := source == rule.Pattern
		if !matched {
			var err error
			matched, err = a.functionMatchers[index].match(source)
			check(err)
		}
		if !matched {
			continue
		}
		if rule.Error != "" {
			panic(rule.Error)
		}
		o := clone(rule.Options)
		return o
	}
	return nil
}
func envOr(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}

func prerenderOnMiss(o object) string {
	routeType, hasRouteType := o["routeType"]
	response, hasResponse := o["response"]
	if !hasRouteType || routeType == nil || routeType == "route" || !hasResponse || response == nil {
		return ""
	}
	switch o["compute"] {
	case "static", "blocking":
		return "sync"
	case "dynamic", "resuming":
		return "dynamic"
	default:
		return ""
	}
}

func (a *adapter) prerenders(outputs []any) {
	if len(outputs) == 0 {
		return
	}
	functions := filepath.Join(a.outputDir, "functions")
	a.ensureDir(functions)
	a.parallel("prerenders", outputs, func(o object) {
		name := str(o["pathname"])
		cfg := obj(o["config"])
		fallback := obj(o["fallback"])
		file := str(fallback["filePath"])
		state := str(fallback["postponedState"])
		configPath := outputPath(functions, a.normalized(name)+".prerender-config.json")
		fallbackPath := ""
		if file != "" {
			fallbackPath = outputPath(functions, a.normalized(name)+".prerender-fallback"+filepath.Ext(file))
		} else if state != "" && cfg["allowQuery"] != nil && len(arr(cfg["allowQuery"])) == 0 {
			fallbackPath = outputPath(functions, a.normalized(name)+".prerender-fallback"+path.Ext(name))
		}
		parent := a.parents[str(o["parentOutputId"])]
		if parent == nil {
			panic(fmt.Errorf("failed to find parent node output %v for prerender %s", o["parentOutputId"], name))
		}
		parentDir := outputPath(functions, a.normalized(str(parent["pathname"]))+".func")
		prerenderDir := outputPath(functions, a.normalized(name)+".func")
		a.ensureDir(filepath.Dir(configPath))
		if name != str(parent["pathname"]) {
			err := os.Symlink(rel(filepath.Dir(prerenderDir), parentDir), prerenderDir)
			if !os.IsExist(err) {
				check(err)
			}
		}
		headers := object{}
		if len(arr(a.Outputs["appPages"])) > 0 {
			headers["vary"] = obj(a.Routing["rsc"])["varyHeader"]
		}
		headers = merge(headers, obj(fallback["initialHeaders"]))
		if state != "" && fallbackPath != "" {
			body := []byte(state)
			origin := str(obj(a.Routing["rsc"])["contentTypeHeader"])
			if file != "" {
				body = append(body, decodeUTF8Lossy(read(file))...)
				if path.Ext(name) != ".rsc" {
					origin = "text/html; charset=utf-8"
				}
			}
			writeOnce(fallbackPath, body)
			headers["content-type"] = fmt.Sprintf("application/x-nextjs-pre-render; state-length=%d; origin=%s", len([]byte(state)), jsonText(origin))
		}
		result := pick(cfg, "allowQuery", "allowHeader", "bypassToken")
		result["group"] = o["groupId"]
		result["exposeErrBody"] = true
		result["expiration"] = 1
		if v, ok := fallback["initialRevalidate"]; ok {
			result["expiration"] = v
		}
		setFrom(result, "staleExpiration", fallback, "initialExpiration")
		result["sourcePath"] = parent["pathname"]
		result["passQuery"] = true
		if truth(cfg["partialFallback"]) {
			result["partialFallback"] = cfg["partialFallback"]
		}
		setFrom(result, "experimentalBypassFor", cfg, "bypassFor")
		if onMiss := prerenderOnMiss(o); onMiss != "" {
			result["onMiss"] = onMiss
		}
		if compute, ok := o["compute"]; ok && compute != nil {
			metadata := object{"compute": compute}
			if htmlSize, ok := o["htmlSize"]; ok && htmlSize != nil {
				metadata["htmlSize"] = htmlSize
			}
			result["initialMetadata"] = metadata
		}
		result["initialHeaders"] = headers
		setFrom(result, "initialStatus", fallback, "initialStatus")
		result["fallback"] = nil
		if fallbackPath != "" {
			result["fallback"] = rel(filepath.Dir(configPath), fallbackPath)
		}
		if o["pprChain"] != nil {
			chain := clone(obj(o["pprChain"]))
			chain["outputPath"] = join("./", a.normalized(name))
			result["chain"] = chain
		}
		writeJSONOnce(configPath, result)
		if file != "" && fallbackPath != "" && state == "" {
			a.links.linkOnce(file, fallbackPath)
		}
		if o["fallback"] != nil && len(headers) == 0 {
			panic("empty initialHeaders")
		}
	})
}
