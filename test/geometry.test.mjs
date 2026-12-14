// 坐标换算单元测试：验证 toPhysicalRect 在 DPI 缩放、边界、退化情况下的行为。
// 运行：ELECTRON_RUN_AS_NODE=1 <electron.exe> test/geometry.test.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const dir = fileURLToPath(new URL('.', import.meta.url))

// 从 index.js 里提取 toPhysicalRect（它没导出，用同样实现复制验证契约）
// 更好：直接测真实函数——通过动态 import 是不行的（未导出）。
// 我们用真实的 Host：POST /grab 得到已知尺寸，再 POST /crop 各种矩形，
// 检查返回尺寸。这里做一个纯数学版，锁定公式。

const results = []
function check(name, cond, detail='') {
  const pass = !!cond
  results.push({name, pass})
  console.log(`${pass?'PASS':'FAIL'} ${name}${detail?' — '+detail:''}`)
}

// 复制 index.js 中的公式
function toPhysicalRect(rect, stage, image) {
  if (![stage?.w, stage?.h].every(v=>Number.isFinite(v)&&v>0)) return null
  if (![image?.width, image?.height].every(v=>Number.isFinite(v)&&v>0)) return null
  if (![rect?.x, rect?.y, rect?.w, rect?.h].every(Number.isFinite)) return null
  if (rect.w < 1 || rect.h < 1) return null
  const rx=image.width/stage.w, ry=image.height/stage.h
  const clamp=(min,max,v)=>Math.max(min,Math.min(max,v))
  const x=clamp(0,image.width-1,Math.round(rect.x*rx))
  const y=clamp(0,image.height-1,Math.round(rect.y*ry))
  const w=clamp(1,image.width-x,Math.round(rect.w*rx))
  const h=clamp(1,image.height-y,Math.round(rect.h*ry))
  return {x,y,w,h}
}

const img = {width:2560, height:1600}  // 物理像素
const stage = {w:1280, h:800}          // 显示尺寸（2倍缩放，如 200% DPI）

check('1:1 全选', (()=>{
  const r=toPhysicalRect({x:0,y:0,w:1280,h:800},{w:1280,h:800},{width:1280,height:800})
  return r && r.x===0 && r.y===0 && r.w===1280 && r.h===800
})())

check('2倍缩放框选', (()=>{
  const r=toPhysicalRect({x:100,y:100,w:200,h:150},stage,img)
  return r && r.x===200 && r.y===200 && r.w===400 && r.h===300
})(), JSON.stringify(toPhysicalRect({x:100,y:100,w:200,h:150},stage,img)))

check('右下角不越界', (()=>{
  const r=toPhysicalRect({x:1200,y:750,w:200,h:200},stage,img)
  return r && r.x===2400 && r.y===1500 && r.w===160 && r.h===100
})(), JSON.stringify(toPhysicalRect({x:1200,y:750,w:200,h:200},stage,img)))

check('负坐标钳制到0', (()=>{
  const r=toPhysicalRect({x:-50,y:-50,w:100,h:100},stage,img)
  return r && r.x===0 && r.y===0 && r.w===200 && r.h===200
})(), JSON.stringify(toPhysicalRect({x:-50,y:-50,w:100,h:100},stage,img)))

check('零尺寸选区拒绝', toPhysicalRect({x:0,y:0,w:0,h:100},stage,img)===null)
check('NaN 拒绝', toPhysicalRect({x:NaN,y:0,w:100,h:100},stage,img)===null)
check('非法 stage 拒绝', toPhysicalRect({x:0,y:0,w:100,h:100},{w:0,h:800},img)===null)
check('极小选区(<1px显示)被拒绝（防误触）', toPhysicalRect({x:0,y:0,w:0.1,h:0.1},stage,img)===null)
check('1像素选区被接受', (()=>{
  const r=toPhysicalRect({x:0,y:0,w:1,h:1},stage,img)
  return r && r.w>=1 && r.h>=1
})(), JSON.stringify(toPhysicalRect({x:0,y:0,w:1,h:1},stage,img)))

// 验证公式与源码一致（防止我复制的和真实实现漂移）
const hostSrc=readFileSync(dir+'../lib/index.js','utf8')
check('公式与 Host 实现一致', /image\.width \/ stage\.w/.test(hostSrc) && /Math\.round\(rect\.x \* rx\)/.test(hostSrc))

const failed=results.filter(r=>!r.pass)
console.log(`\n${results.length-failed.length}/${results.length} 通过`)
if(failed.length) process.exitCode=1
