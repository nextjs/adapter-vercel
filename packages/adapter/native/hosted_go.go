package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const goImageDir = "image"

func isObject(v any) bool { _, ok := v.(map[string]any); return ok }

func assertGoPathname(value any, description string) {
	s, ok := value.(string)
	valid := ok && strings.HasPrefix(s, "/") && !strings.ContainsAny(s, "\\\x00?#")
	if valid && s != "/" {
		for _, part := range strings.Split(s[1:], "/") {
			if part == "" || part == "." || part == ".." {
				valid = false
			}
		}
	}
	if !valid {
		panic("Invalid Go " + description)
	}
}

func assertGoRouteOutput(o object) {
	if (o["type"] != "APP_ROUTE" && o["type"] != "MIDDLEWARE") || o["runtime"] != "go" {
		panic("Go is supported only for App Router route.go handlers and proxy.go middleware outputs")
	}
	if str(o["id"]) == "" {
		panic("Go outputs require a route id and sourcePage")
	}
	assertGoPathname(o["pathname"], "output pathname")
	assertGoPathname(o["sourcePage"], "sourcePage")
	if o["type"] == "MIDDLEWARE" {
		page := str(o["sourcePage"])
		_, matchers := obj(o["config"])["matchers"].([]any)
		if (page != "/proxy" && page != "/src/proxy") || o["pathname"] != "/_middleware" || !isObject(o["config"]) || !matchers {
			panic("Go middleware requires a root or src proxy.go source, /_middleware pathname, and matchers")
		}
	} else if !strings.HasSuffix(str(o["sourcePage"]), "/route") {
		panic("Go sourcePage must identify an App Router route handler")
	}
	if !filepath.IsAbs(str(o["filePath"])) {
		panic("Go filePath must be an absolute path to the precompiled server")
	}
	if !isObject(o["assets"]) || !isObject(o["assetsHashes"]) || !isObject(o["config"]) {
		panic("Go outputs require assets, assetsHashes, and config objects")
	}
}

func assertGoAssets(assets object) {
	paths, files := map[string]string{}, map[string]bool{}
	for destination, source := range assets {
		parts := strings.Split(destination, "/")
		if destination == "" || strings.ContainsAny(destination, "\\\x00") || strings.HasPrefix(destination, "/") || (len(destination) > 1 && destination[1] == ':') {
			panic("Invalid Go asset destination: expected a normalized relative file path")
		}
		for _, part := range parts {
			if part == "" || part == "." || part == ".." {
				panic("Invalid Go asset destination: expected a normalized relative file path")
			}
		}
		switch strings.ToLower(parts[0]) {
		case "executable", "user-server", ".vc-config.json":
			panic("Reserved Go function asset destination: " + destination)
		}
		key := strings.ToLower(destination)
		if files[key] {
			panic("Conflicting Go asset destinations: " + destination)
		}
		files[key] = true
		for i := 1; i <= len(parts); i++ {
			prefix := strings.Join(parts[:i], "/")
			portable := strings.ToLower(prefix)
			if previous, ok := paths[portable]; ok && previous != prefix {
				panic("Conflicting Go asset destinations: " + destination)
			}
			paths[portable] = prefix
		}
		if !filepath.IsAbs(str(source)) {
			panic("Go asset " + destination + " requires an absolute source path")
		}
	}
	for name := range files {
		parts := strings.Split(name, "/")
		for i := 1; i < len(parts); i++ {
			if files[strings.Join(parts[:i], "/")] {
				panic("Conflicting Go asset destinations: " + name)
			}
		}
	}
}

func collectGoRouteOutputs(outputs object) []any {
	result := []any{}
	ids := map[string]bool{}
	for _, kind := range []string{"appRoutes", "appPages", "pages", "pagesApi", "staticFiles", "middleware"} {
		entries := arr(outputs[kind])
		if kind == "middleware" && outputs[kind] != nil {
			entries = []any{outputs[kind]}
		}
		for _, entry := range entries {
			o := obj(entry)
			value, present := o["runtime"]
			if !present || value == "nodejs" || value == "edge" {
				continue
			}
			if value != "go" {
				panic(fmt.Sprintf("Unsupported Next.js adapter output runtime: %v", value))
			}
			if kind != "appRoutes" && kind != "middleware" {
				panic("Go " + kind + " outputs are unsupported; only App Router route.go handlers are supported")
			}
			if kind == "middleware" && o["type"] != "MIDDLEWARE" {
				panic("Go middleware outputs are unsupported unless they use the MIDDLEWARE output type")
			}
			if kind == "appRoutes" && o["type"] != "APP_ROUTE" {
				panic("Go App Router outputs require the APP_ROUTE output type")
			}
			assertGoRouteOutput(o)
			if ids[str(o["id"])] {
				panic("Duplicate Go output id: " + str(o["id"]))
			}
			ids[str(o["id"])] = true
			result = append(result, o)
		}
	}
	for _, entry := range arr(outputs["prerenders"]) {
		if ids[str(obj(entry)["parentOutputId"])] {
			panic("Go route outputs cannot be prerender parents")
		}
	}
	return result
}

func (a *adapter) goSourceFile(page string) string {
	usesSrc := !directory(filepath.Join(a.ProjectDir, "app")) && directory(filepath.Join(a.ProjectDir, "src", "app"))
	source := sourceFile(a.ProjectDir, page, []string{"go"}, []string{"app"}, usesSrc, false, false)
	if source == "" || !strings.HasSuffix(source, "/route.go") {
		panic("Could not resolve Go route.go source for " + page)
	}
	return source
}

func (a *adapter) goOutputName(o object) string {
	if o["type"] == "MIDDLEWARE" {
		return str(o["pathname"]) + ".func"
	}
	return a.normalized(str(o["pathname"])) + ".func"
}

func goOutputCollision(name string) {
	panic(&os.PathError{Op: "Refusing to replace a non-Go function output", Path: name, Err: os.ErrExist})
}

func existingGoFunction(name string) bool {
	info, err := os.Lstat(name)
	if os.IsNotExist(err) {
		return false
	}
	check(err)
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		goOutputCollision(name)
	}
	configPath := filepath.Join(name, ".vc-config.json")
	info, err = os.Lstat(configPath)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		goOutputCollision(name)
	}
	var previous object
	data, err := os.ReadFile(configPath)
	if err != nil {
		goOutputCollision(name)
	}
	if err := json.Unmarshal(data, &previous); err != nil {
		goOutputCollision(name)
	}
	isContainer := previous["runtime"] == "container"
	isExecutable := previous["runtime"] == "executable" && previous["handler"] == "executable"
	if (!isContainer && !isExecutable) || previous["runtimeLanguage"] != "go" || obj(previous["framework"])["slug"] != "nextjs" {
		goOutputCollision(name)
	}
	return true
}

func ensureGoFunctionParent(root, name string) {
	check(os.MkdirAll(root, 0777))
	current := root
	parts := strings.Split(rel(root, filepath.Dir(name)), "/")
	for _, part := range append([]string{""}, parts...) {
		if part != "" && part != "." {
			current = filepath.Join(current, part)
			err := os.Mkdir(current, 0777)
			if !os.IsExist(err) {
				check(err)
			}
		}
		info, err := os.Lstat(current)
		check(err)
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			goOutputCollision(name)
		}
	}
}

type preparedGoFunction struct {
	executable map[string]object
	handler    string
	imageDir   string
}

func isGoExecutableFile(value any) bool {
	if !isObject(value) {
		return false
	}
	file := obj(value)
	if len(file) != 2 {
		return false
	}
	fsPath, ok := file["fsPath"].(string)
	if !ok || !filepath.IsAbs(fsPath) {
		return false
	}
	mode, ok := file["mode"].(float64)
	return ok && mode == float64(0755)
}

func parsePreparedGoFunction(value any) preparedGoFunction {
	if isObject(value) {
		m := obj(value)
		if rawFiles, hasFiles := m["files"]; hasFiles {
			if len(m) != 1 || !isObject(rawFiles) {
				panic("Go packager must provide executable and user-server files")
			}
			files := obj(rawFiles)
			if len(files) != 2 || !isGoExecutableFile(files["executable"]) || !isGoExecutableFile(files["user-server"]) {
				panic("Go packager must provide executable and user-server files")
			}
			return preparedGoFunction{
				executable: map[string]object{
					"executable":  obj(files["executable"]),
					"user-server": obj(files["user-server"]),
				},
			}
		}
		handler, ok := m["handler"].(string)
		if !ok || handler == "" {
			panic("Go packager must return a container image handler and optional image")
		}
		for key := range m {
			if key != "handler" && key != "image" {
				panic("Go packager must return a container image handler and optional image")
			}
		}
		imageDir := ""
		if rawImage, hasImage := m["image"]; hasImage {
			if !isObject(rawImage) {
				panic("Go packager image must be an OCI layout with an absolute directory")
			}
			img := obj(rawImage)
			dir, ok := img["directory"].(string)
			if img["type"] != "oci-layout" || !ok || !filepath.IsAbs(dir) {
				panic("Go packager image must be an OCI layout with an absolute directory")
			}
			for key := range img {
				if key != "type" && key != "directory" {
					panic("Go packager image must be an OCI layout with an absolute directory")
				}
			}
			imageDir = dir
		}
		return preparedGoFunction{
			handler:  handler,
			imageDir: imageDir,
		}
	}
	panic("Go packager must return a container image handler and optional image")
}

func goRegions(value any) any {
	regions := arr(value)
	if s, ok := value.(string); ok {
		regions = []any{s}
	}
	result := []any{}
	for _, region := range regions {
		if region == "global" {
			panic("Go preferredRegion=\"global\" is unsupported")
		}
	}
	for _, region := range regions {
		if region == "auto" {
			return nil
		}
	}
	for _, region := range regions {
		if region == "home" {
			for _, r := range strings.Split(os.Getenv("VERCEL_FUNCTION_REGIONS"), ",") {
				if r != "" {
					result = append(result, r)
				}
			}
		} else {
			result = append(result, region)
		}
	}
	if len(result) == 0 {
		return nil
	}
	return result
}

func copyRegularFile(source, destination, assetName string, mode os.FileMode) {
	info, err := os.Stat(source)
	check(err)
	if !info.Mode().IsRegular() {
		panic("Go asset is not a regular file: " + assetName)
	}
	check(os.MkdirAll(filepath.Dir(destination), 0777))
	in, err := os.Open(source)
	check(err)
	defer in.Close()
	out, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	check(err)
	_, err = io.Copy(out, in)
	closeErr := out.Close()
	check(err)
	check(closeErr)
	check(os.Chmod(destination, mode))
}

func copyLayoutDir(src, dst string) {
	info, err := os.Stat(src)
	check(err)
	if !info.IsDir() {
		panic("Go OCI layout is not a directory: " + src)
	}
	copyEntry(src, dst)
}

type preparedGoOutput struct {
	functionDir    string
	functionConfig object
	prepared       preparedGoFunction
	assets         object
}

func (a *adapter) goOutputs(outputs []any) {
	if len(outputs) == 0 {
		return
	}
	functions := filepath.Join(a.outputDir, "functions")
	paths := map[string]string{}
	for _, entry := range outputs {
		o := obj(entry)
		assertGoRouteOutput(o)
		name := a.goOutputName(o)
		key := strings.ToLower(name)
		if previous, ok := paths[key]; ok && previous != name {
			panic("Conflicting Go function output: " + name)
		}
		paths[key] = name
	}

	// Validate and prepare every output before writing any function directories.
	preparedOutputs := make([]preparedGoOutput, 0, len(outputs))
	for _, entry := range outputs {
		o := obj(entry)
		var source string
		if o["type"] == "MIDDLEWARE" {
			source = strings.TrimPrefix(str(o["sourcePage"]), "/") + ".go"
			info, err := os.Stat(filepath.Join(a.ProjectDir, source))
			check(err)
			if !info.Mode().IsRegular() {
				panic("Could not resolve Go proxy source: " + source)
			}
		} else {
			source = a.goSourceFile(str(o["sourcePage"]))
		}
		options := clone(a.functionOptions(source, str(o["pathname"])))
		cfg := obj(o["config"])
		if architecture := str(options["architecture"]); architecture != "" && architecture != "x86_64" {
			panic("Go target architecture conflicts with function configuration for " + source)
		}
		if options["regions"] == nil {
			if regions := goRegions(cfg["preferredRegion"]); regions != nil {
				options["regions"] = regions
			}
		}
		prepared := parsePreparedGoFunction(a.GoFunctions[str(o["id"])])
		assets := obj(o["assets"])
		if prepared.executable != nil {
			assertGoAssets(assets)
			options["runtime"] = "executable"
			options["handler"] = "executable"
		} else {
			if len(assets) > 0 {
				panic(fmt.Sprintf("Go function %s cannot include separate assets because it runs as a container image. Embed them in the executable, for example with go:embed.", source))
			}
			options["runtime"] = "container"
			options["handler"] = prepared.handler
			if prepared.imageDir != "" {
				options["image"] = object{
					"type": "oci-layout",
					"path": goImageDir,
				}
			}
		}
		options["runtimeLanguage"] = "go"
		options["architecture"] = "x86_64"
		options["supportsResponseStreaming"] = true
		if cfg["maxDuration"] != nil {
			options["maxDuration"] = cfg["maxDuration"]
		}
		options["operationType"] = "API"
		options["framework"] = object{"slug": "nextjs", "version": a.NextVersion}
		preparedOutputs = append(preparedOutputs, preparedGoOutput{
			functionDir:    outputPath(functions, a.goOutputName(o)),
			functionConfig: options,
			prepared:       prepared,
			assets:         assets,
		})
	}

	for _, item := range preparedOutputs {
		ensureGoFunctionParent(functions, item.functionDir)
		existingGoFunction(item.functionDir)
		stage, err := os.MkdirTemp(filepath.Dir(item.functionDir), ".go-function-")
		check(err)
		func() {
			defer os.RemoveAll(stage)
			if item.prepared.executable != nil {
				for destination, value := range item.assets {
					info, err := os.Stat(str(value))
					check(err)
					copyRegularFile(str(value), outputPath(stage, destination), destination, info.Mode().Perm())
				}
				for destination, file := range item.prepared.executable {
					copyRegularFile(str(file["fsPath"]), filepath.Join(stage, destination), destination, 0755)
				}
			} else if item.prepared.imageDir != "" {
				copyLayoutDir(item.prepared.imageDir, filepath.Join(stage, goImageDir))
			}
			writeJSON(filepath.Join(stage, ".vc-config.json"), item.functionConfig)
			if existingGoFunction(item.functionDir) {
				check(os.RemoveAll(item.functionDir))
			}
			check(os.Rename(stage, item.functionDir))
		}()
	}
}

func removeGoRouteParams(destination string) string {
	query := strings.IndexByte(destination, '?')
	if query < 0 {
		return destination
	}
	end := len(destination)
	if hash := strings.IndexByte(destination[query:], '#'); hash >= 0 {
		end = query + hash
	}
	parts := strings.Split(destination[query+1:end], "&")
	remaining := []string{}
	for _, part := range parts {
		key := strings.SplitN(part, "=", 2)[0]
		if !strings.HasPrefix(key, "nxtP") && !strings.HasPrefix(key, "nxtI") {
			remaining = append(remaining, part)
		}
	}
	if len(remaining) == len(parts) {
		return destination
	}
	result := destination[:query]
	if len(remaining) > 0 {
		result += "?" + strings.Join(remaining, "&")
	}
	return result + destination[end:]
}
