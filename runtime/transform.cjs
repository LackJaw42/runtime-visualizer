const babel = require('@babel/core')
const path = require('node:path')
const root = process.env.RV_ROOT
function included(file) {
  const rel = path.relative(root,file)
  const own = path.relative(__dirname,file)
  return !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules')
    && (own.startsWith('..') || path.isAbsolute(own)) && /\.[cm]?[jt]s$/.test(file)
}

function instrument({types:t}) {
  const ref = () => t.memberExpression(t.identifier('globalThis'), t.identifier('__runtimeVisualizer'))
  const call = (method,...args) => t.callExpression(t.memberExpression(ref(),t.identifier(method)),args)
  return {visitor:{
    Function: {exit(p,state) {
      const node = p.node
      if (!node.loc || !node.body || node.generator) return
      const owner = p.findParent(q=>q.isClass())
      const key = node.key || p.parent.id || p.parent.key || p.parent.left?.property || p.parent.left
      let name = node.id?.name || key?.name || key?.value || '<anonymous>'
      const method = p.isClassMethod() || p.isClassPrivateMethod() || p.isObjectMethod()
      if (method && owner) name = (owner.node.id?.name || '<class>')+'.'+name
      const token = p.scope.generateUidIdentifier('span')
      const err = p.scope.generateUidIdentifier('error')
      const fields = Object.keys(t.getBindingIdentifiers(node.params)).slice(0,16)
        .map(k=>t.objectProperty(t.stringLiteral(k), t.identifier(k)))
      const receiver = method && !(node.kind==='constructor' && owner?.node.superClass) ? t.thisExpression() : t.nullLiteral()
      const args = [t.stringLiteral(String(name)),t.stringLiteral(path.relative(root,state.filename).replaceAll('\\','/')),
        t.numericLiteral(node.loc.start.line),t.objectExpression(fields),receiver,t.stringLiteral(method?'method':'function')]
      p.ensureBlock()
      const body = node.body
      if (node.async) {
        const callback = t.arrowFunctionExpression([], body, true)
        node.body = t.blockStatement([t.returnStatement(call('asyncCall',...args,callback))])
        return
      }
      p.traverse({
        Function(q){q.skip()},
        ReturnStatement(q){
          q.node.argument = call('value',token,q.node.argument || t.unaryExpression('void',t.numericLiteral(0)))
        }
      })
      node.body = t.blockStatement([
        t.variableDeclaration('const',[t.variableDeclarator(token, call('enter',...args))]),
        t.tryStatement(body,t.catchClause(err,t.blockStatement([
          t.expressionStatement(call('fail',token,err)), t.throwStatement(err)
        ])),t.blockStatement([t.expressionStatement(call('leave',token))]))
      ],body.directives)
      body.directives = []
    }}
  }}
}

function transform(source,filename,esm) {
  const plugins = [instrument]
  if (filename.endsWith('ts')) {
    plugins.push([require('@babel/plugin-transform-typescript'),{allowDeclareFields:true}])
    if (!esm) plugins.push(require('@babel/plugin-transform-modules-commonjs'))
  }
  return babel.transformSync(source,{filename,plugins,sourceType:esm?'module':'unambiguous',
    parserOpts:{allowReturnOutsideFunction:!esm},configFile:false,babelrc:false,retainLines:true}).code
}
module.exports = {included,transform}
