// Canvas-based Flamegraph / Timeline view for large traces.
let flameViewStart=0, flameViewEnd=0, flameScrollY=0, flameZoomed=false
let flameBars=[], flameDrag=null, flameHovered=null

function flameBounds(){
  let minT=Infinity, maxT=0, maxDepth=0
  const fallbackEnd=events[pos-1]?.t||1
  for(const n of nodes.values()){
    if(n.t<minT)minT=n.t
    const endT=n.end?n.end.t:fallbackEnd
    if(endT>maxT)maxT=endT
    if(n.depth>maxDepth)maxDepth=n.depth
  }
  if(!isFinite(minT)){minT=0;maxT=1}
  if(maxT<=minT)maxT=minT+1
  return {minT,maxT,maxDepth}
}

function drawFlame(query){
  const cv=$('flameCanvas'), host=$('flame')
  if(!cv||host.hidden)return
  const w=host.clientWidth||800, h=host.clientHeight||500
  const dpr=window.devicePixelRatio||1
  if(cv.width!==Math.round(w*dpr)||cv.height!==Math.round(h*dpr)){
    cv.width=Math.round(w*dpr); cv.height=Math.round(h*dpr)
  }
  const ctx=cv.getContext('2d')
  ctx.setTransform(dpr,0,0,dpr,0,0)
  const cs=getComputedStyle(document.documentElement)
  const bg=cs.getPropertyValue('--bg').trim()||'#191b1b'
  const pine=cs.getPropertyValue('--pine').trim()||'#495e57'
  const slate=cs.getPropertyValue('--slate').trim()||'#45474b'
  const yellow=cs.getPropertyValue('--yellow').trim()||'#f4ce14'
  const paper=cs.getPropertyValue('--paper').trim()||'#f5f7f8'
  const dim=cs.getPropertyValue('--dim').trim()||'#bbc4c1'

  ctx.fillStyle=bg
  ctx.fillRect(0,0,w,h)

  if(!nodes.size){
    flameBars=[]
    $('flameInfo').textContent=''
    ctx.fillStyle=dim
    ctx.font='13px system-ui,sans-serif'
    ctx.textAlign='center'
    ctx.fillText(events.length?'At the beginning of the trace':done?'No calls recorded':'Waiting for calls…',w/2,h/2)
    return
  }

  const {minT,maxT,maxDepth}=flameBounds()
  if(!flameZoomed){flameViewStart=minT;flameViewEnd=maxT}
  const span=Math.max(1,flameViewEnd-flameViewStart)
  const padX=14, topY=38, rowH=24, gap=3
  const usableW=Math.max(1,w-padX*2)
  const maxScroll=Math.max(0,(maxDepth+2)*(rowH+gap)+topY-h)
  flameScrollY=Math.max(0,Math.min(maxScroll,flameScrollY))

  // Time axis ruler
  ctx.strokeStyle=slate
  ctx.lineWidth=1
  ctx.beginPath()
  ctx.moveTo(padX,topY-6)
  ctx.lineTo(w-padX,topY-6)
  ctx.stroke()
  ctx.fillStyle=dim
  ctx.font='11px SFMono-Regular,Consolas,monospace'
  ctx.textAlign='left'
  const ticks=Math.min(8,Math.max(2,Math.floor(usableW/130)))
  for(let i=0;i<=ticks;i++){
    const frac=i/ticks
    const x=padX+frac*usableW
    const t=Math.round(flameViewStart+frac*span)
    ctx.fillText(fmt(t),i===ticks?x-50:x+2,topY-12)
  }

  const fallbackEnd=events[pos-1]?.t||maxT
  flameBars=[]
  ctx.font='12px SFMono-Regular,Consolas,monospace'
  for(const n of nodes.values()){
    const startT=n.t, endT=n.end?n.end.t:fallbackEnd
    if(endT<flameViewStart||startT>flameViewEnd)continue
    const y=topY+n.depth*(rowH+gap)-flameScrollY
    if(y+rowH<topY-4||y>h)continue
    const x1=padX+Math.max(0,(startT-flameViewStart)/span)*usableW
    const x2=padX+Math.min(1,(endT-flameViewStart)/span)*usableW
    const bw=Math.max(2,x2-x1)
    const match=!query||(n._search||(n._search=(n.name+' '+n.file).toLowerCase())).includes(query)
    const cc=nodeColor(n)
    const fill=n.end?.error?'#b91c1c':(cc||(n.kind==='method'?pine:slate))
    const isSel=n.id===selected
    ctx.globalAlpha=match?1:.18
    ctx.fillStyle=fill
    ctx.fillRect(x1,y,bw,rowH)
    if(isSel){
      ctx.strokeStyle=yellow
      ctx.lineWidth=2
      ctx.strokeRect(x1+1,y+1,Math.max(1,bw-2),rowH-2)
    }
    if(bw>34){
      ctx.save()
      ctx.beginPath()
      ctx.rect(x1+4,y,bw-8,rowH)
      ctx.clip()
      ctx.fillStyle=n.end?.error?'#fff':(cc?contrast(cc):paper)
      ctx.fillText(n.name+' · '+fmt(Math.max(0,endT-startT)),x1+5,y+16)
      ctx.restore()
    }
    flameBars.push({n,x:x1,y,w:bw,h:rowH,startT,endT})
  }
  ctx.globalAlpha=1
  $('flameInfo').textContent=nodes.size+' calls · '+fmt(Math.round(span))+(flameZoomed?' (zoomed)':'')
}

function flameHit(mx,my){
  for(let i=flameBars.length-1;i>=0;i--){
    const b=flameBars[i]
    if(mx>=b.x&&mx<=b.x+b.w&&my>=b.y&&my<=b.y+b.h)return b
  }
  return null
}

function initFlame(){
  const cv=$('flameCanvas'), tip=$('flameTip')
  $('flameReset').onclick=()=>{flameZoomed=false;flameScrollY=0;drawFlame($('filter').value.trim().toLowerCase())}
  cv.onwheel=e=>{
    e.preventDefault()
    if(!nodes.size)return
    const r=cv.getBoundingClientRect()
    const padX=14, usableW=Math.max(1,r.width-padX*2)
    const frac=Math.max(0,Math.min(1,(e.clientX-r.left-padX)/usableW))
    const span=Math.max(1,flameViewEnd-flameViewStart)
    const factor=e.deltaY>0?1.25:0.78
    const nextSpan=Math.max(10,span*factor)
    const anchor=flameViewStart+frac*span
    const {minT,maxT}=flameBounds()
    flameViewStart=Math.max(minT,anchor-frac*nextSpan)
    flameViewEnd=Math.min(maxT,flameViewStart+nextSpan)
    flameZoomed=(flameViewEnd-flameViewStart)<(maxT-minT)*0.999
    drawFlame($('filter').value.trim().toLowerCase())
  }
  cv.onpointerdown=e=>{
    if(e.button!==0)return
    flameDrag={x:e.clientX,y:e.clientY,start:flameViewStart,end:flameViewEnd,sy:flameScrollY,moved:false}
    cv.setPointerCapture(e.pointerId)
  }
  cv.onpointermove=e=>{
    const r=cv.getBoundingClientRect()
    const mx=e.clientX-r.left, my=e.clientY-r.top
    if(flameDrag){
      const dx=e.clientX-flameDrag.x, dy=e.clientY-flameDrag.y
      if(Math.abs(dx)+Math.abs(dy)>3)flameDrag.moved=true
      if(flameDrag.moved){
        const span=flameDrag.end-flameDrag.start
        const usableW=Math.max(1,r.width-28)
        const dt=-dx/usableW*span
        const {minT,maxT}=flameBounds()
        let ns=flameDrag.start+dt, ne=flameDrag.end+dt
        if(ns<minT){ne+=minT-ns;ns=minT}
        if(ne>maxT){ns-=ne-maxT;ne=maxT}
        flameViewStart=Math.max(minT,ns); flameViewEnd=Math.min(maxT,ne)
        flameScrollY=Math.max(0,flameDrag.sy-dy)
        drawFlame($('filter').value.trim().toLowerCase())
      }
      return
    }
    const hit=flameHit(mx,my)
    flameHovered=hit
    if(hit){
      tip.hidden=false
      tip.textContent=hit.n.name+' — '+hit.n.file+':'+hit.n.line+' · '+fmt(Math.max(0,hit.endT-hit.startT))
      tip.style.left=Math.min(r.width-220,Math.max(8,mx+12))+'px'
      tip.style.top=Math.max(8,my-28)+'px'
      cv.style.cursor='pointer'
    }else{
      tip.hidden=true
      cv.style.cursor='grab'
    }
  }
  cv.onpointerup=e=>{
    if(flameDrag&&!flameDrag.moved){
      const r=cv.getBoundingClientRect()
      const hit=flameHit(e.clientX-r.left,e.clientY-r.top)
      if(hit){selected=hit.n.id;following=false;refresh()}
    }
    flameDrag=null
  }
  cv.onpointerleave=()=>{tip.hidden=true}
  cv.ondblclick=e=>{
    const r=cv.getBoundingClientRect()
    const hit=flameHit(e.clientX-r.left,e.clientY-r.top)
    if(hit&&hit.endT>hit.startT){
      flameViewStart=hit.startT; flameViewEnd=hit.endT; flameZoomed=true
      drawFlame($('filter').value.trim().toLowerCase())
    }
  }
}
initFlame()
