// Build-time Go source transform. Keep instrumentation out of the user's files.
package main

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
)

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func parameters(fields *ast.FieldList) []string {
	var names []string
	if fields != nil {
		for _, field := range fields.List {
			for _, id := range field.Names {
				if id.Name != "_" {
					names = append(names, id.Name)
				}
			}
		}
	}
	return names
}

func main() {
	in, out, file, helper := os.Args[1], os.Args[2], filepath.ToSlash(os.Args[3]), os.Args[4]
	fs := token.NewFileSet()
	f, err := parser.ParseFile(fs, in, nil, parser.ParseComments)
	check(err)
	if f.Name.Name != "main" {
		check(fmt.Errorf("expected a runnable Go main package"))
	}
	for _, decl := range f.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		name, kind := fn.Name.Name, "function"
		if fn.Recv != nil {
			var buf bytes.Buffer
			check(format.Node(&buf, fs, fn.Recv.List[0].Type))
			name = strings.TrimPrefix(buf.String(), "*") + "." + name
			kind = "method"
		}
		args := append(parameters(fn.Recv), parameters(fn.Type.Params)...)
		var fields, results []string
		for _, a := range args {
			fields = append(fields, fmt.Sprintf("%q:%s", a, a))
		}
		if fn.Type.Results != nil {
			for _, r := range fn.Type.Results.List {
				if len(r.Names) == 0 {
					r.Names = []*ast.Ident{ast.NewIdent("_")}
				}
				for _, n := range r.Names {
					if n.Name == "_" {
						n.Name = fmt.Sprintf("__rvResult%d", len(results))
					}
					results = append(results, n.Name)
				}
			}
		}
		stmt := fmt.Sprintf("package main;func _(){defer __rvEnter(%q,%q,%q,%d,map[string]interface{}{%s},func()[]interface{}{return []interface{}{%s}})()}",
			name, kind, file, fs.Position(fn.Pos()).Line, strings.Join(fields, ","), strings.Join(results, ","))
		stub, err := parser.ParseFile(token.NewFileSet(), "", stmt, 0)
		check(err)
		body := stub.Decls[0].(*ast.FuncDecl).Body.List
		fn.Body.List = append(body, fn.Body.List...)
	}
	var buf bytes.Buffer
	check(format.Node(&buf, fs, f))
	check(os.WriteFile(out, buf.Bytes(), 0600))
	data, err := os.ReadFile(helper)
	check(err)
	check(os.WriteFile(filepath.Join(filepath.Dir(out), "trace.go"), data, 0600))
}
