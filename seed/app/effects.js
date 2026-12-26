// Two overlapping bands of standing waves, printed on six text planes.
const inks = ['#10312e','#125044','#16705a','#229777','#3ecb94','#8affc7']
const glyphs = ' .:;+x*=#%@$'
const noise = '01/<>+%$#?▓▒'
const random = () => noise[Math.floor(Math.random()*noise.length)]
const letters = [
  ['  #########',' ##########','####       ',' ########  ','  ######## ','       ####','########## ','#########  '],
  ['###########','###########','     ##### ','    #####  ','  #####    ',' #####     ','###########','###########'],
  ['  #########',' ##########','####       ','####       ','####       ','####       ',' ##########','  #########']
]
const stamp = Array.from({length:9}, (_,y) => {
  const line = i => ' '.repeat(4-Math.floor(i/2)) + [0,1,2,1].map(n=>letters[n][i] || '           ').join('  ')
  const prev = ' '+line(y-1)
  return Array.from(line(y)+'  ',(c,x)=> c==='#' ? '█' : prev[x]==='#' ? '░' : ' ').join('')
})

export function startEffects(upgraded) {
  const body = document.body, field = document.querySelector('#field')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const rows = stamp.map((_,i)=> {
    const row = document.createElement('span')
    row.style.color = ['#bcffdc','#9dffd2','#80ffc3','#67ffb7','#4bfab0','#32eba4','#25dd99','#1ccd8b','#12805c'][i]
    document.querySelector('#logo').append(row)
    return row
  })
  const planes = inks.map(color=>{
    const pre = document.createElement('pre')
    pre.style.color = color
    field.append(pre)
    return pre
  })
  let w,h, cells, columns, timer, last, t=0, phase=0, pulse=-10, intro=0, decoded=false
  let home = body.classList.contains('home')
  function resize() {
    const font = Math.max(11,Math.ceil(Math.sqrt(innerWidth*innerHeight/17500)))
    field.style.fontSize = font+'px'
    w = Math.ceil(innerWidth/(font*.602))+1
    h = Math.ceil(innerHeight/font)
    columns = Array.from({length:w},()=>[Math.random()*100, .24+Math.random()*.54])
    cells = Array.from({length:w*h}, (_,i)=>{
      const x = (i%w)/w-.5, y = (i/w|0)/h-.5
      return {x,y,r:Math.hypot(x,y),a:Math.atan2(y,x),seed:Math.random(),
        fade: Math.min(1,Math.max(0,(Math.hypot(x*1.65,y+.025)-.31)*4))}
    })
    restart()
  }
  function frame() {
    const now = performance.now(), dt = Math.min(.12,(now-last)/1000)
    last = now
    const state = body.dataset.state, thinking = state==='thinking', rain = state==='coding'
    const still = reduced.matches
    if (!still) { t+=dt; phase+=dt*(home?.42:thinking?1.25:state==='writing'?.55:.14) }
    const age = still ? 10 : t-intro
    if (home && !decoded) {
      rows.forEach((row,y)=>row.textContent = Array.from(stamp[y],(c,x)=>
        c===' ' || age > .014*x+.03*y+Math.random()*.42 ? c : random()).join(''))
      decoded = age>1.5
    }
    const clock = document.querySelector('#time'), time = new Date().toTimeString().slice(0,8)
    clock.hidden = still
    if(clock.textContent!==time) clock.textContent=time
    const bands = planes.map(()=>[])
    const lines = planes.map(()=>Array(w).fill(' '))
    const decode = upgraded && !still && t<1.8
    const wave = still ? 10 : (t-pulse)*.65
    const {sin,cos,abs} = Math
    for(let i=0;i<cells.length;i++) {
      const {x,y,r,a,seed,fade} = cells[i], col=i%w
      const u = x*7 + phase, v = y*8 - phase*.6
      // Warped contour spacing makes the front of each ribbon fold over itself.
      const z = v + 1.55*sin(u+y*3) + .7*cos(v+u*.7) + .44*sin(2*u-v+phase)
      const d = abs(sin(z*.92+phase))
      let f = .08 + .34*d**4 + .42*d**36 + .14*cos(17*z) + .17*(seed-.5)
      if(home) f *= fade
      if(seed>.986) f=Math.max(f,(seed-.986)*43)
      if(thinking) f = .11+.7*(.5+.5*sin(4*a-34*r+phase*4))**4 + seed*.12
      if(rain) {
        const [offset,speed] = columns[col]
        const tail = (offset+t*speed-y)%1
        f = Math.max(.1*f,1-tail*2.9)
      }
      if(wave<.9) f+=.9*Math.exp(-900*(r-wave)**2)
      const scrambling = decode && t<.2+(y+.5)*1.05+seed*.5
      if(scrambling) f=.15+seed*.85
      if(f>.072) {
        const level = Math.min(5,Math.floor(f*6))
        lines[level][col] = scrambling || rain && f>.2 ? random() : glyphs[Math.min(11,Math.ceil(f*11))]
      }
      if(col===w-1) lines.forEach((line,j)=>{ bands[j].push(line.join('')); line.fill(' ') })
    }
    planes.forEach((pre,j)=>pre.textContent=bands[j].join('\n'))
    field.style.opacity = home ? '0.86' : decode ? '0.55' : state || wave<.9 ? '0.32' : '0.19'
    if(!still) timer=setTimeout(frame,50)
  }
  function restart() {
    clearTimeout(timer)
    last=performance.now()
    if(!document.hidden) frame()
  }
  new MutationObserver(changes=>{
    if(changes.some(c=>c.attributeName==='data-state') && body.dataset.state==='working') pulse=t
    if(home!==body.classList.contains('home')) {
      home=!home; intro=t; decoded=false
      restart()
    }
  }).observe(body,{attributeFilter:['class','data-state']})
  reduced.addEventListener('change',restart)
  document.addEventListener('visibilitychange',restart)
  addEventListener('resize',resize)
  resize()
}
