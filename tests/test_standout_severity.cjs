"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

const source=fs.readFileSync(path.join(__dirname,"../site/app.js"),"utf8");
const start=source.indexOf("function classifyStandoutMovement(item) {");
assert.ok(start>=0,"Expected the site's real standalone classification helper");
const end=source.indexOf("\n}\n",start);
assert.ok(end>start,"Expected the classifier's closing brace");
const classify=vm.runInNewContext("("+source.slice(start,end+2)+")");
function severity(delta,climb=0,repeated=false) {
  const amount=BigInt(delta);
  return classify({change:{delta:amount},climb,bigGain:amount>=8_000_000_000n,repeatWith:repeated?{}:null});
}

test("net-change thresholds preserve notable, high and extreme",()=>{
  assert.equal(severity(8_000_000_000n),"notable");
  assert.equal(severity(11_999_999_999n),"notable");
  assert.equal(severity(12_000_000_000n),"high");
  assert.equal(severity(13_610_158_806n),"high"); // LowTierNova on Nov 27, 2026
  assert.equal(severity(24_999_999_999n),"high");
  assert.equal(severity(25_000_000_000n),"extreme");
});
test("rank jumps still escalate independently of gains",()=>{
  assert.equal(severity(1n,5),"notable");
  assert.equal(severity(1n,10),"high");
  assert.equal(severity(8_000_000_000n,5),"high");
});
test("repeated large gain retains extreme precedence",()=>{
  assert.equal(severity(20_000_000_000n,0,true),"extreme");
});
