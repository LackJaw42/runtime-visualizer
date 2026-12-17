//! Zero-dependency `#[trace]` procedural macro for `runtime-visualizer`.
//!
//! Usage:
//! - `#[trace]` on a function or method
//! - `#[trace(Cart)]` on a method to include the type name (`Cart::method`)
//! - `#[trace(Cart, total)]` on a method to also track `self.total` before/after changes

extern crate proc_macro;

use proc_macro::{Delimiter, Group, TokenStream, TokenTree};

/// Traces a Rust function or method call with Runtime Visualizer.
#[proc_macro_attribute]
pub fn trace(attr: TokenStream, item: TokenStream) -> TokenStream {
    let mut attr_idents = Vec::new();
    for tt in attr {
        if let TokenTree::Ident(id) = tt {
            attr_idents.push(id.to_string());
        }
    }
    let type_name = attr_idents.first().cloned();
    let tracked_fields: Vec<String> = if attr_idents.len() > 1 {
        attr_idents[1..].to_vec()
    } else {
        Vec::new()
    };

    let tokens: Vec<TokenTree> = item.into_iter().collect();
    let Some(fn_idx) = tokens
        .iter()
        .position(|t| matches!(t, TokenTree::Ident(id) if id.to_string() == "fn"))
    else {
        return "compile_error!(\"#[trace] can only be applied to functions and methods\");"
            .parse()
            .unwrap();
    };

    let is_async = tokens[..fn_idx]
        .iter()
        .any(|t| matches!(t, TokenTree::Ident(id) if id.to_string() == "async"));

    let fn_name = match tokens.get(fn_idx + 1) {
        Some(TokenTree::Ident(id)) => id.to_string(),
        _ => {
            return "compile_error!(\"#[trace] could not parse function name\");"
                .parse()
                .unwrap();
        }
    };

    // Find the parameter list `(...)` after `fn <name>` (skipping optional `<...>` generics).
    let mut i = fn_idx + 2;
    let mut angle = 0usize;
    let mut params_idx = None;
    while i < tokens.len() {
        match &tokens[i] {
            TokenTree::Punct(p) if p.as_char() == '<' => angle += 1,
            TokenTree::Punct(p) if p.as_char() == '>' && angle > 0 => angle -= 1,
            TokenTree::Group(g) if angle == 0 && g.delimiter() == Delimiter::Parenthesis => {
                params_idx = Some(i);
                break;
            }
            _ => {}
        }
        i += 1;
    }

    let Some(params_idx) = params_idx else {
        return "compile_error!(\"#[trace] could not parse parameter list\");"
            .parse()
            .unwrap();
    };

    // Body is the final `{ ... }` group.
    let Some(body_idx) = tokens.len().checked_sub(1) else {
        return "compile_error!(\"#[trace] expected function body\");"
            .parse()
            .unwrap();
    };
    let body_group = match &tokens[body_idx] {
        TokenTree::Group(g) if g.delimiter() == Delimiter::Brace => g,
        _ => {
            return "compile_error!(\"#[trace] expected function body block\");"
                .parse()
                .unwrap();
        }
    };

    let params_group = match &tokens[params_idx] {
        TokenTree::Group(g) => g,
        _ => unreachable!(),
    };
    let (has_self, param_names) = parse_params(params_group);

    let is_method = has_self || type_name.is_some();
    let display_name = match type_name {
        Some(ty) => format!("{ty}::{fn_name}"),
        None => fn_name,
    };
    let kind_expr = if is_method {
        "::runtime_visualizer::CallKind::Method"
    } else {
        "::runtime_visualizer::CallKind::Function"
    };

    let mut prelude = String::from("{ let mut __rv_args = ::std::collections::BTreeMap::new(); ");
    for p in &param_names {
        prelude.push_str(&format!(
            "__rv_args.insert({p:?}.to_string(), ::runtime_visualizer::preview(&{p})); "
        ));
    }
    for f in &tracked_fields {
        prelude.push_str(&format!(
            "__rv_args.insert(\"self.{f}\".to_string(), ::runtime_visualizer::preview(&self.{f})); "
        ));
    }
    prelude.push_str(&format!(
        "let mut __rv_span = ::runtime_visualizer::Span::enter({display_name:?}, {kind_expr}, ::std::file!(), ::std::line!(), __rv_args); "
    ));

    let body_src = body_group.stream().to_string();
    if is_async {
        prelude.push_str(&format!("let __rv_ret = async {{ {body_src} }}.await; "));
    } else {
        prelude.push_str(&format!("let __rv_ret = (|| {{ {body_src} }})(); "));
    }
    for f in &tracked_fields {
        prelude.push_str(&format!(
            "__rv_span.record_after(\"self.{f}\", ::runtime_visualizer::preview(&self.{f})); "
        ));
    }
    prelude.push_str("__rv_span.set_result(&__rv_ret); __rv_ret }");

    let new_body: TokenStream = prelude.parse().expect("valid generated body");
    let mut out = TokenStream::new();
    out.extend(tokens[..body_idx].iter().cloned());
    out.extend(new_body);
    out
}

fn parse_params(group: &Group) -> (bool, Vec<String>) {
    let mut has_self = false;
    let mut names = Vec::new();
    let mut current: Vec<TokenTree> = Vec::new();
    let mut angle = 0usize;

    let mut flush = |chunk: &mut Vec<TokenTree>| {
        if chunk.is_empty() {
            return;
        }
        // Check for self receiver (`self`, `&self`, `&mut self`, `mut self`, `self: ...`)
        if chunk
            .iter()
            .any(|t| matches!(t, TokenTree::Ident(id) if id.to_string() == "self"))
        {
            has_self = true;
            chunk.clear();
            return;
        }
        // Find `:` separating pattern from type
        if let Some(colon) = chunk
            .iter()
            .position(|t| matches!(t, TokenTree::Punct(p) if p.as_char() == ':'))
        {
            let pat = &chunk[..colon];
            // Accept simple `ident` or `mut ident` (skip `_` and destructuring patterns)
            let ident = match pat {
                [TokenTree::Ident(id)] => Some(id.to_string()),
                [TokenTree::Ident(m), TokenTree::Ident(id)] if m.to_string() == "mut" => {
                    Some(id.to_string())
                }
                _ => None,
            };
            if let Some(name) = ident {
                if name != "_" {
                    names.push(name);
                }
            }
        }
        chunk.clear();
    };

    for tt in group.stream() {
        match &tt {
            TokenTree::Punct(p) if p.as_char() == '<' => {
                angle += 1;
                current.push(tt);
            }
            TokenTree::Punct(p) if p.as_char() == '>' && angle > 0 => {
                angle -= 1;
                current.push(tt);
            }
            TokenTree::Punct(p) if p.as_char() == ',' && angle == 0 => {
                flush(&mut current);
            }
            _ => current.push(tt),
        }
    }
    flush(&mut current);
    (has_self, names)
}
