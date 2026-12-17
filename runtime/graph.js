const canvas=$('canvas'), graphCv=$('graphCanvas')
const CANVAS_THRESHOLD=500
let viewMode='tree', graphMode=false, canvasMode=false, autoFit=true, zoom=1, offsetX=0, offsetY=0, bounds=[1,1]
let origin=[0,0], layoutKey='', points=new Map(), currentGraph
let drag=null, occurrences=[], occurrenceIndex=-1
let graphCacheKey='', renderedKey='', lastFocus=null, vertexEls=new Map(), edgeElsByVertex=new Map()
function switchView(mode){
  if(mode===true)mode='graph'
  if(mode===false)mode='tree'
  viewMode=mode
  graphMode=mode==='graph'
  $('graph').hidden=mode!=='graph'
  $('flame').hidden=mode!=='flame'
  $('columns').hidden=$('tree').hidden=mode!=='tree'
  $('treeView').setAttribute('aria-pressed',String(mode==='tree'))
  $('graphView').setAttribute('aria-pressed',String(mode==='graph'))
  $('flameView').setAttribute('aria-pressed',String(mode==='flame'))
  $('occurrence').hidden=true
  refresh(true)
}
$('treeView').onclick=()=>switchView('tree')
$('graphView').onclick=()=>switchView('graph')
$('flameView').onclick=()=>switchView('flame')

function graphHost(){return $('graph')}
function placeGraph(){
  if(canvasMode&&currentGraph){paintCanvasGraph(currentGraph);return}
  $('scene')?.setAttribute('transform','translate('+offsetX+' '+offsetY+') scale('+zoom+')')
}
function fitGraph(){
  autoFit=true
  const {clientWidth:w,clientHeight:h}=graphHost()
  zoom=Math.min(1.25,w/bounds[0],Math.max(1,h-70)/bounds[1])
  offsetX=(w-bounds[0]*zoom)/2-origin[0]*zoom
  offsetY=24+(h-70-bounds[1]*zoom)/2-origin[1]*zoom
  placeGraph()
}
function scaleGraph(factor,x=graphHost().clientWidth/2,y=graphHost().clientHeight/2){
  autoFit=false
  const next=Math.min(4,Math.max(.00001,zoom*factor))
  offsetX=x-(x-offsetX)*next/zoom
  offsetY=y-(y-offsetY)*next/zoom
  zoom=next
  placeGraph()
}
$('fit').onclick=fitGraph
$('in').onclick=()=>scaleGraph(1.3)
$('out').onclick=()=>scaleGraph(1/1.3)
function onGraphWheel(e){
  e.preventDefault()
  const r=graphHost().getBoundingClientRect()
  scaleGraph(e.deltaY>0?.88:1.14,e.clientX-r.left,e.clientY-r.top)
}
canvas.onwheel=onGraphWheel
graphCv.onwheel=onGraphWheel
function hitCanvasVertex(clientX,clientY){
  if(!currentGraph)return null
  const r=graphCv.getBoundingClientRect()
  const wx=(clientX-r.left-offsetX)/zoom, wy=(clientY-r.top-offsetY)/zoom
  const rr=26*26
  for(let i=currentGraph.vertices.length-1;i>=0;i--){
    const v=currentGraph.vertices[i], dx=wx-v.point.x, dy=wy-v.point.y
    if(dx*dx+dy*dy<=rr)return v
  }
  return null
}
canvas.onpointerdown=e=>{
  if(e.button!==0)return
  drag={x:e.clientX,y:e.clientY,left:offsetX,top:offsetY,id:e.target.closest('[data-id]')?.dataset.id}
  const point=currentGraph?.byId.get(Number(drag.id))?.point
  if(point)Object.assign(drag,{point,px:point.x,py:point.y})
  canvas.setPointerCapture(e.pointerId)
}
graphCv.onpointerdown=e=>{
  if(e.button!==0)return
  const v=hitCanvasVertex(e.clientX,e.clientY)
  drag={x:e.clientX,y:e.clientY,left:offsetX,top:offsetY,id:v?String(v.ids.at(-1)):undefined}
  if(v)Object.assign(drag,{point:v.point,px:v.point.x,py:v.point.y})
  graphCv.setPointerCapture(e.pointerId)
}
function onGraphMove(e){
  if(!drag)return
  const dx=e.clientX-drag.x,dy=e.clientY-drag.y
  if(Math.abs(dx)+Math.abs(dy)<4&&!drag.moved)return
  drag.moved=true;autoFit=false
  if(drag.point){
    drag.point.x=drag.px+dx/zoom
    drag.point.y=drag.py+dy/zoom
    drag.point.fixed=true
    if(canvasMode)paintCanvasGraph(currentGraph)
    else renderNetwork(currentGraph,true)
    return
  }
  offsetX=drag.left+dx;offsetY=drag.top+dy
  placeGraph()
}
canvas.onpointermove=onGraphMove
graphCv.onpointermove=onGraphMove
function inspectCall(id){
  if(!nodes.has(id))return
  selected=id;following=false
  refresh()
  const box=$('detail')
  if(box.scrollTop)box.scrollTop=0
}
function onGraphUp(){
  if(drag?.id&&!drag.moved)inspectCall(Number(drag.id))
  drag=null
}
canvas.onpointerup=onGraphUp
graphCv.onpointerup=onGraphUp
canvas.onpointercancel=graphCv.onpointercancel=()=>{drag=null}
canvas.onkeydown=e=>{
  if(e.key==='Enter'||e.key===' '){
    e.preventDefault()
    inspectCall(Number(e.target.dataset.id))
  }
}
$('earlier').onclick=()=>inspectCall(occurrences[occurrenceIndex-1])
$('later').onclick=()=>inspectCall(occurrences[occurrenceIndex+1])

// Group by source location. Each edge retains the direction of the observed call.
function drawGraph(query){
  const cacheKey=treeVersion+'|'+query+'|'+colorVersion+'|'+(done&&pos===events.length?1:0)
  if(cacheKey===graphCacheKey&&currentGraph){
    const focus=currentGraph.byId.get(selected)||null
    occurrences=focus?.ids||[]
    occurrenceIndex=occurrences.indexOf(selected)
    $('occurrence').hidden=occurrences.length<2
    $('ordinal').textContent=(occurrenceIndex+1)+' / '+occurrences.length
    $('earlier').disabled=occurrenceIndex<=0
    $('later').disabled=occurrenceIndex>=occurrences.length-1
    if(renderedKey===cacheKey&&(canvasMode||$('scene'))){
      currentGraph.focus=focus
      if(focus!==lastFocus){
        if(canvasMode)paintCanvasGraph(currentGraph)
        else updateGraphFocus(lastFocus,focus)
        lastFocus=focus
      }
      return
    }
    currentGraph.focus=focus
    renderNetwork(currentGraph,false)
    renderedKey=cacheKey
    lastFocus=focus
    return
  }
  const groups=new Map(), byId=new Map(), edges=new Map()
  const finishedEnd=done&&pos===events.length
  for(const n of nodes.values()){
    const key=n._key
    let group=groups.get(key)
    if(!group){
      group={...n,key,ids:[],active:0,errors:0,deltas:0,match:!query||(n._search||(n._search=(n.name+' '+n.file).toLowerCase())).includes(query)}
      groups.set(key,group)
    }
    byId.set(n.id,group)
    group.ids.push(n.id)
    const isRunning=!n.end&&!finishedEnd
    if(isRunning)group.active++
    if(n.end?.error)group.errors++
    group.deltas+=n._changes
    const parent=byId.get(n.parent)
    if(parent){
      const pair=parent.id+'-'+group.id
      let edge=edges.get(pair)
      if(!edge){
        edge={from:parent,to:group,count:0,active:false}
        edges.set(pair,edge)
      }
      edge.count++
      if(isRunning)edge.active=true
    }
  }
  const focus=byId.get(selected)||null
  occurrences=focus?.ids||[]
  occurrenceIndex=occurrences.indexOf(selected)
  $('occurrence').hidden=occurrences.length<2
  $('ordinal').textContent=(occurrenceIndex+1)+' / '+occurrences.length
  $('earlier').disabled=occurrenceIndex<=0
  $('later').disabled=occurrenceIndex>=occurrences.length-1
  $('network').textContent=groups.size+(groups.size===1?' vertex':' vertices')+' · '+edges.size+(edges.size===1?' edge':' edges')
  if(!groups.size){
    graphCacheKey=renderedKey=''
    lastFocus=null
    currentGraph=null
    canvasMode=false
    canvas.hidden=false; graphCv.hidden=true
    $('colorLegend').hidden=true
    canvas.innerHTML='<text x="50%" y="50%" text-anchor="middle">'+(events.length?'At the beginning of the trace':done?'No calls recorded':'Waiting for calls…')+'</text>'
    return
  }

  const vertices=[...groups.values()]
  let sigParts=[]
  for(const v of vertices)sigParts.push(v.key)
  sigParts.push('|')
  for(const k of edges.keys())sigParts.push(k)
  const signature=sigParts.join('\x01')
  // Reuse positions when only counts, selection or playback state have changed.
  const previous=points
  points=new Map()
  for(let i=0;i<vertices.length;i++){
    const v=vertices[i]
    let pt=previous.get(v.key)
    if(!pt){
      const radius=85*Math.sqrt(i)
      pt={x:radius*Math.cos(i*2.4),y:radius*Math.sin(i*2.4)}
    }
    v.point=pt
    points.set(v.key,pt)
  }
  const layoutChanged=signature!==layoutKey
  if(layoutChanged){
    arrange(vertices,[...edges.values()])
    layoutKey=signature
  }
  currentGraph={vertices,edges,focus,byId}
  graphCacheKey=cacheKey
  renderNetwork(currentGraph,layoutChanged)
  renderedKey=cacheKey
  lastFocus=focus
}

// Small networks can settle in several stable configurations. Prefer ones
// where connections do not cross or pass through unrelated vertices.
function arrange(vertices,edges){
  settle(vertices,edges)
  if(vertices.length>45||edges.length>90||vertices.some(v=>v.point.fixed))return
  const links=edges.filter(e=>e.from!==e.to)
  function side(a,b,c){return (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)}
  function score(){
    let cost=0
    for(const {from,to} of links){
      const a=from.point,b=to.point
      const dx=b.x-a.x,dy=b.y-a.y,len=dx*dx+dy*dy||1
      for(const {point:p} of vertices){
        if(p===a||p===b)continue
        const t=Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/len))
        cost+=Math.max(0,85-Math.hypot(p.x-a.x-t*dx,p.y-a.y-t*dy))
      }
      for(const other of links){
        const c=other.from.point,d=other.to.point
        if(side(a,b,c)*side(a,b,d)<0&&side(c,d,a)*side(c,d,b)<0)cost+=30
      }
    }
    return cost
  }
  let best=score(),saved=vertices.map(v=>({...v.point}))
  for(let trial=1;trial<=8&&best>0;trial++){
    vertices.forEach(({point:p},i)=>{
      const angle=i*(2.4+trial*.51)
      p.x=100*Math.sqrt(i)*Math.cos(angle)
      p.y=100*Math.sqrt(i)*Math.sin(angle)
    })
    settle(vertices,edges)
    const cost=score()
    if(cost<best){
      best=cost
      saved=vertices.map(v=>({...v.point}))
    }
  }
  vertices.forEach((v,i)=>Object.assign(v.point,saved[i]))
}

// Springs connect callers and callees. Local repulsion keeps unrelated vertices
// and their labels apart. Spatial buckets avoid comparing every pair in a trace.
function settle(vertices,edges){
  const iterations=vertices.length<100?110:vertices.length<1000?35:8
  const cell=310
  for(let step=0;step<iterations;step++){
    const grid=new Map()
    for(const {point:p} of vertices){
      p.dx=-p.x*.006
      p.dy=-p.y*.021
      const cx=Math.floor(p.x/cell),cy=Math.floor(p.y/cell)
      for(let x=cx-1;x<=cx+1;x++)for(let y=cy-1;y<=cy+1;y++){
        const nearby=grid.get(x+','+y)
        if(!nearby)continue
        for(const q of nearby){
          const vx=p.x-q.x||.001,vy=p.y-q.y||.001
          const d=Math.hypot(vx,vy)
          if(d>cell)continue
          const repel=(Math.max(0,155-d)*.25+Math.min(12,95000/(d*d))*(1-d/cell))/d
          p.dx+=vx*repel;p.dy+=vy*repel
          q.dx-=vx*repel;q.dy-=vy*repel
        }
      }
      const key=cx+','+cy
      if(!grid.has(key))grid.set(key,[])
      grid.get(key).push(p)
    }
    for(const {from,to} of edges){
      if(from===to)continue
      const a=from.point,b=to.point
      const dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy)||1
      const spring=(d-165)*.095/d
      a.dx+=dx*spring;a.dy+=dy*spring
      b.dx-=dx*spring;b.dy-=dy*spring
    }
    for(const {point:p} of vertices){
      if(p.fixed)continue
      const speed=Math.min(1,18/(Math.hypot(p.dx,p.dy)||1))*(1-step/iterations)
      p.x+=p.dx*speed;p.y+=p.dy*speed
    }
  }
}

function loopRoute(a,neighbors){
  // Choose the widest available sector around a recursive call.
  let angle=0,best=-Infinity
  for(let i=0;i<8;i++){
    const theta=i*Math.PI/4
    let space=2
    for(const p of neighbors){
      const dx=p.x-a.x,dy=p.y-a.y
      space=Math.min(space,(dy*Math.cos(theta)-dx*Math.sin(theta))/(Math.hypot(dx,dy)||1))
    }
    if(space>best){best=space;angle=theta}
  }
  const cos=Math.cos(angle),sin=Math.sin(angle)
  const point=(x,y)=>[a.x+x*cos-y*sin,a.y+x*sin+y*cos]
  const [x,y]=point(0,-77)
  return {path:`M${point(-19,-17)} C${point(-84,-95)} ${point(84,-95)} ${point(21,-22)}`,
    x,y,samples:[point(0,-77),point(-34,-55),point(34,-55),[...point(28,-32),true]]}
}

function routeEdge(a,b,reverse){
  const dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy)||1
  const bend=reverse?Math.min(68,d*.4):0
  const cx=(a.x+b.x)/2-dy/d*bend,cy=(a.y+b.y)/2+dx/d*bend
  // Trim at the vertex boundaries so arrowheads never hide behind circles.
  const len=Math.hypot(d/2,bend)||1
  const sx=a.x+26*(cx-a.x)/len,sy=a.y+26*(cy-a.y)/len
  const tx=b.x+33*(cx-b.x)/len,ty=b.y+33*(cy-b.y)/len
  const samples=[]
  for(let i=0;i<=16;i++){
    const t=i/16,u=1-t
    samples.push([u*u*sx+2*u*t*cx+t*t*tx,u*u*sy+2*u*t*cy+t*t*ty,i>=14])
  }
  return {samples,path:`M${sx} ${sy} Q${cx} ${cy} ${tx} ${ty}`,x:(sx+2*cx+tx)/4,y:(sy+2*cy+ty)/4}
}

// Pick the least obstructed side of each vertex. Include arrow tips, edge
// weights and already placed labels in the collision check.
function placeLabels(vertices,routes){
  const grid=new Map()
  function cells(box,visit){
    for(let i=Math.floor(box.x/120);i<=Math.floor((box.x+box.w)/120);i++){
      for(let j=Math.floor(box.y/120);j<=Math.floor((box.y+box.h)/120);j++)visit(i+','+j)
    }
  }
  function add(box){
    cells(box,key=>{
      if(!grid.has(key))grid.set(key,[])
      grid.get(key).push(box)
    })
  }
  function score(box){
    let cost=0
    cells(box,key=>{
      for(const other of grid.get(key)||[]){
        if(box.x<other.x+other.w&&box.x+box.w>other.x&&box.y<other.y+other.h&&box.y+box.h>other.y)cost+=other.cost
      }
    })
    return cost
  }
  for(const {point:{x,y}} of vertices)add({x:x-31,y:y-31,w:62,h:62,cost:100})
  for(const {route,count} of routes){
    if(count>1)add({x:route.x-16,y:route.y-10,w:32,h:20,cost:80})
    for(const [x,y,tip] of route.samples)add({x:x-6,y:y-6,w:12,h:12,cost:tip?50:2})
  }
  for(const v of vertices){
    const {x,y}=v.point
    const w=Math.max(v.label.length*8.6,v.meta.length*7.4)+10
    const options=[[0,51],[0,-51],[-38-w/2,0],[38+w/2,0],[-25,51],[25,51],[-25,-51],[25,-51]]
    let best=Infinity
    for(const [dx,dy] of options){
      const box={x:x+dx-w/2,y:y+dy-17,w,h:34,cost:150}
      const cost=score(box)
      if(cost<best){
        best=cost
        v.caption={dx,dy,box}
      }
      if(!best)break
    }
    add(v.caption.box)
  }
}

function styleVertexEl(el,g,chosen){
  if(!el)return
  el.setAttribute('class',chosen?'chosen':'')
  const cc=nodeColor(g)
  const circle=el.querySelector('circle.vertex')
  if(circle){
    circle.setAttribute('fill',cc||(chosen?'var(--yellow)':g.kind==='method'?'var(--pine)':'var(--slate)'))
    circle.setAttribute('stroke',chosen||g.active?'var(--yellow)':'var(--paper)')
    circle.setAttribute('stroke-width',chosen&&cc?'3':'2')
  }
}

function updateGraphFocus(prev,next){
  const touchedEdges=new Set()
  if(prev){
    styleVertexEl(vertexEls.get(prev.id),prev,false)
    for(const item of edgeElsByVertex.get(prev.id)||[])touchedEdges.add(item)
  }
  if(next){
    styleVertexEl(vertexEls.get(next.id),next,true)
    for(const item of edgeElsByVertex.get(next.id)||[])touchedEdges.add(item)
  }
  const ring=$('focusRing')
  if(ring){
    if(next){
      ring.setAttribute('cx',next.point.x)
      ring.setAttribute('cy',next.point.y)
      ring.removeAttribute('hidden')
    }else{
      ring.setAttribute('hidden','')
    }
  }
  for(const {el,edge} of touchedEdges){
    const hot=edge.active||edge.from===next||edge.to===next
    const p=el.firstElementChild?.nextElementSibling
    if(p){
      p.setAttribute('stroke',hot?'var(--yellow)':'var(--dim)')
      p.setAttribute('stroke-width',hot?'2.9':'2')
      p.setAttribute('marker-end',`url(#${hot?'highlight':'normal'})`)
    }
    const wt=el.querySelector('text.weight')
    if(wt)wt.setAttribute('class',hot?'weight hot':'weight')
  }
}

function updateColorLegend(vertices){
  const el=$('colorLegend')
  if(!el)return
  const items=new Map()
  for(const g of vertices){
    const cls=classOf(g)
    if(cls&&colorState.classes[cls])items.set('class:'+cls,[cls,colorState.classes[cls]])
    else if(g.file&&colorState.files?.[g.file])items.set('file:'+g.file,[g.file,colorState.files[g.file]])
  }
  if(!items.size){el.hidden=true;return}
  el.hidden=false
  el.innerHTML=[...items.values()].slice(0,12).map(([label,color])=>
    '<span class="legend-item"><i style="background:'+color+'"></i>'+esc(label)+'</span>'
  ).join('')
}

function paintCanvasGraph({vertices,edges,focus}){
  const host=graphHost()
  const w=host.clientWidth||800, h=host.clientHeight||500
  const dpr=window.devicePixelRatio||1
  if(graphCv.width!==Math.round(w*dpr)||graphCv.height!==Math.round(h*dpr)){
    graphCv.width=Math.round(w*dpr); graphCv.height=Math.round(h*dpr)
  }
  const ctx=graphCv.getContext('2d')
  ctx.setTransform(dpr,0,0,dpr,0,0)
  ctx.clearRect(0,0,w,h)
  const cs=getComputedStyle(document.documentElement)
  const yellow=cs.getPropertyValue('--yellow').trim()||'#f4ce14'
  const pine=cs.getPropertyValue('--pine').trim()||'#495e57'
  const slate=cs.getPropertyValue('--slate').trim()||'#45474b'
  const paper=cs.getPropertyValue('--paper').trim()||'#f5f7f8'
  const dim=cs.getPropertyValue('--dim').trim()||'#bbc4c1'
  const bg=cs.getPropertyValue('--bg').trim()||'#191b1b'

  ctx.save()
  ctx.translate(offsetX,offsetY)
  ctx.scale(zoom,zoom)

  // Draw edges
  for(const {from:a,to:b,count,active} of edges.values()){
    const hot=active||a===focus||b===focus
    ctx.globalAlpha=a.match||b.match?1:.12
    ctx.strokeStyle=hot?yellow:dim
    ctx.lineWidth=hot?2.9:2
    ctx.beginPath()
    if(a===b){
      ctx.arc(a.point.x,a.point.y-36,22,0,Math.PI*2)
    }else{
      const dx=b.point.x-a.point.x, dy=b.point.y-a.point.y, d=Math.hypot(dx,dy)||1
      const sx=a.point.x+26*dx/d, sy=a.point.y+26*dy/d
      const tx=b.point.x-30*dx/d, ty=b.point.y-30*dy/d
      ctx.moveTo(sx,sy); ctx.lineTo(tx,ty)
      ctx.stroke()
      // Arrowhead
      const ang=Math.atan2(ty-sy,tx-sx)
      ctx.fillStyle=hot?yellow:dim
      ctx.beginPath()
      ctx.moveTo(tx,ty)
      ctx.lineTo(tx-11*Math.cos(ang-.4),ty-11*Math.sin(ang-.4))
      ctx.lineTo(tx-11*Math.cos(ang+.4),ty-11*Math.sin(ang+.4))
      ctx.closePath()
      ctx.fill()
      continue
    }
    ctx.stroke()
  }

  // Draw vertices
  const showLabels=zoom>=.35
  ctx.textAlign='center'
  for(const g of vertices){
    const {x,y}=g.point, chosen=focus===g, cc=nodeColor(g)
    ctx.globalAlpha=g.match?1:.18
    if(chosen||g.active){
      ctx.beginPath()
      ctx.arc(x,y,30,0,Math.PI*2)
      ctx.strokeStyle=yellow
      ctx.lineWidth=chosen?2.4:1.5
      ctx.stroke()
    }
    ctx.beginPath()
    ctx.arc(x,y,24,0,Math.PI*2)
    ctx.fillStyle=cc||(chosen?yellow:g.kind==='method'?pine:slate)
    ctx.fill()
    ctx.strokeStyle=chosen||g.active?yellow:paper
    ctx.lineWidth=chosen&&cc?3:2
    ctx.stroke()

    const symbol=g.errors?'!':({module:'◇',method:'M',class:'C'})[g.kind]||'ƒ'
    ctx.fillStyle=cc?contrast(cc):(chosen?bg:paper)
    ctx.font='600 20px SFMono-Regular,Consolas,monospace'
    ctx.fillText(symbol,x,y+7)

    if(showLabels||chosen){
      ctx.font='600 13px SFMono-Regular,Consolas,monospace'
      ctx.fillStyle=chosen?yellow:paper
      ctx.fillText(g.label,x,y+44)
    }
  }
  ctx.restore()
}

function renderNetwork({vertices,edges,focus}){
  updateColorLegend(vertices)
  canvasMode=vertices.length>CANVAS_THRESHOLD
  canvas.hidden=canvasMode
  graphCv.hidden=!canvasMode
  if(canvasMode){
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity
    for(const g of vertices){
      g.label=g.name.length>20?g.name.slice(0,7)+'…'+g.name.slice(-12):g.name
      const {x,y}=g.point
      left=Math.min(left,x-95);right=Math.max(right,x+95)
      top=Math.min(top,y-50);bottom=Math.max(bottom,y+70)
    }
    origin=[left,top]
    bounds=[Math.max(1,right-left),Math.max(1,bottom-top)]
    $('network').textContent=vertices.length+' vertices · '+edges.size+' edges (Canvas)'
    if(autoFit)fitGraph()
    else paintCanvasGraph({vertices,edges,focus})
    return
  }
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity
  const parts=['<defs>']
  for(const [id,color] of [['normal','var(--dim)'],['highlight','var(--yellow)']]){
    parts.push(`<marker id="${id}" markerUnits="userSpaceOnUse" markerWidth="15" markerHeight="14" refX="14" refY="7" orient="auto"><path d="M0 0 L15 7 L0 14 L3 7 Z" fill="${color}"/></marker>`)
  }
  parts.push('</defs><g id="scene" text-anchor="middle">')
  const routes=[],edgeList=[],neighbors=new Map(vertices.map(v=>[v,[]]))
  for(const edge of edges.values()){
    const {from,to}=edge
    if(from===to)continue
    neighbors.get(from).push(to.point)
    neighbors.get(to).push(from.point)
  }
  let edgeIdx=0
  for(const edge of edges.values()){
    const {from:a,to:b,count,active}=edge
    const hot=active||a===focus||b===focus
    const reverse=edges.has(b.id+'-'+a.id)
    const route=a===b?loopRoute(a.point,neighbors.get(a)):routeEdge(a.point,b.point,reverse)
    routes.push({route,count})
    edgeList.push(edge)
    const {path,x,y}=route
    const label=esc(a.name+' → '+b.name+' · '+count+(count===1?' call':' calls'))
    parts.push(`<g class="edge" data-e="${edgeIdx++}" opacity="${a.match||b.match?1:.12}"><title>${label}</title><path class="${active?'flow':''}" d="${path}" fill="none" stroke="${hot?'var(--yellow)':'var(--dim)'}" stroke-width="${hot?2.9:2}" marker-end="url(#${hot?'highlight':'normal'})"/>${count>1?`<text class="weight ${hot?'hot':''}" x="${x}" y="${y+4}">${count}×</text>`:''}</g>`)
  }
  for(const g of vertices){
    g.label=g.name.length>20?g.name.slice(0,7)+'…'+g.name.slice(-12):g.name
    g.meta=g.ids.length+(g.ids.length===1?' call':' calls')+(g.active?' · '+g.active+' live':'')+(g.deltas?' · Δ'+g.deltas:'')+(g.errors?' · '+g.errors+' failed':'')
  }
  placeLabels(vertices,routes)
  for(const g of vertices){
    const {x,y}=g.point
    const loop=edges.has(g.id+'-'+g.id)
    if(loop){
      left=Math.min(left,x-105);right=Math.max(right,x+105)
      bottom=Math.max(bottom,y+100)
    }
    left=Math.min(left,x-95);right=Math.max(right,x+95)
    top=Math.min(top,y-(loop?98:46));bottom=Math.max(bottom,y+82)
    const chosen=focus===g, cc=nodeColor(g)
    const symbol=g.errors?'!':({module:'◇',method:'M',class:'C'})[g.kind]||'ƒ'
    const fill=cc||(chosen?'var(--yellow)':g.kind==='method'?'var(--pine)':'var(--slate)')
    const stroke=chosen||g.active?'var(--yellow)':'var(--paper)'
    const glyphStyle=cc?` style="fill:${contrast(cc)}"`:''
    const {label,meta,caption:{dx,dy,box}}=g
    left=Math.min(left,box.x-12);right=Math.max(right,box.x+box.w+12)
    top=Math.min(top,box.y-12);bottom=Math.max(bottom,box.y+box.h+12)
    parts.push(`<g role="button" tabindex="0" class="${chosen?'chosen':''}" data-vid="${g.id}" data-id="${g.ids.at(-1)}" transform="translate(${x} ${y})" opacity="${g.match?1:.18}"><title>${esc(g.name+' — '+g.file+':'+g.line)}</title>${g.active?'<circle r="30" fill="none" stroke="var(--yellow)" opacity=".6" stroke-width="1.5"/>':''}<circle class="vertex" r="24" fill="${fill}" stroke="${stroke}" stroke-width="${chosen&&cc?3:2}"/><text class="glyph" y="7"${glyphStyle}>${symbol}</text><text class="caption" x="${dx}" y="${dy-4}">${esc(label)}</text><text class="caption meta" x="${dx}" y="${dy+13}">${meta}</text></g>`)
  }
  parts.push(`<circle id="focusRing" r="30" fill="none" stroke="var(--yellow)" opacity=".9" stroke-width="2.2" pointer-events="none"${focus?` cx="${focus.point.x}" cy="${focus.point.y}"`:' hidden'}/>`)
  origin=[left,top]
  bounds=[right-left,bottom-top]
  parts.push('</g>')
  canvas.innerHTML=parts.join('')
  vertexEls=new Map()
  edgeElsByVertex=new Map()
  const scene=$('scene')
  if(scene){
    for(let el=scene.firstElementChild;el;el=el.nextElementSibling){
      const vid=el.dataset.vid
      if(vid!==undefined){
        vertexEls.set(Number(vid),el)
      }else if(el.dataset.e!==undefined){
        const edge=edgeList[Number(el.dataset.e)]
        const item={el,edge}
        let aList=edgeElsByVertex.get(edge.from.id)
        if(!aList){aList=[];edgeElsByVertex.set(edge.from.id,aList)}
        aList.push(item)
        if(edge.to!==edge.from){
          let bList=edgeElsByVertex.get(edge.to.id)
          if(!bList){bList=[];edgeElsByVertex.set(edge.to.id,bList)}
          bList.push(item)
        }
      }
    }
  }
  if(autoFit)fitGraph()
  else placeGraph()
}
