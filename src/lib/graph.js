// Build message-activity time series (sent vs received, per day / per month) and
// render them as a self-contained, interactive HTML chart (no external libs).
import { macAbsToDate } from './db.js';

const REACTION_ADD_MIN = 2000;
const REACTION_ADD_MAX = 2007;
const REACTION_REMOVE_MIN = 3000;
const REACTION_REMOVE_MAX = 3007;

function isReaction(at) {
  return (at >= REACTION_ADD_MIN && at <= REACTION_ADD_MAX) || (at >= REACTION_REMOVE_MIN && at <= REACTION_REMOVE_MAX);
}

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function monthKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayLabel(d) {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}
function monthLabel(d) {
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/**
 * Bucket messages by day or by month, counting sent (from me) vs received.
 * Tapbacks and group/system events are excluded so the counts track real
 * messages. Empty buckets between the first and last message are filled with
 * zeros so the timeline reads continuously.
 *
 * @param {object[]} rows - raw message rows (from fetchMessages)
 * @param {{by?: 'day'|'month'}} opts
 * @returns {{key:string,label:string,sent:number,received:number,total:number}[]}
 */
export function buildSeries(rows, { by = 'day' } = {}) {
  const buckets = new Map();
  let min = null;
  let max = null;
  for (const r of rows) {
    if (isReaction(r.associated_message_type)) continue;
    if (r.item_type && r.item_type !== 0) continue; // group name change, joins, etc.
    const d = macAbsToDate(r.date);
    if (!d) continue;
    const key = by === 'month' ? monthKey(d) : dayKey(d);
    let b = buckets.get(key);
    if (!b) {
      b = { sent: 0, received: 0 };
      buckets.set(key, b);
    }
    if (r.is_from_me) b.sent++;
    else b.received++;
    if (!min || d < min) min = d;
    if (!max || d > max) max = d;
  }
  if (!min) return [];

  const series = [];
  const cursor = by === 'month' ? new Date(min.getFullYear(), min.getMonth(), 1) : new Date(min.getFullYear(), min.getMonth(), min.getDate());
  const end = by === 'month' ? new Date(max.getFullYear(), max.getMonth(), 1) : new Date(max.getFullYear(), max.getMonth(), max.getDate());
  while (cursor <= end) {
    const key = by === 'month' ? monthKey(cursor) : dayKey(cursor);
    const b = buckets.get(key) || { sent: 0, received: 0 };
    series.push({
      key,
      label: by === 'month' ? monthLabel(cursor) : dayLabel(cursor),
      sent: b.sent,
      received: b.received,
      total: b.sent + b.received,
    });
    if (by === 'month') cursor.setMonth(cursor.getMonth() + 1);
    else cursor.setDate(cursor.getDate() + 1);
  }
  return series;
}

// ---------- HTML rendering ----------

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function totals(series) {
  return series.reduce(
    (acc, b) => {
      acc.sent += b.sent;
      acc.received += b.received;
      return acc;
    },
    { sent: 0, received: 0 }
  );
}

/**
 * Render an interactive HTML chart. The document embeds both the daily and
 * monthly series so the page can toggle granularity (day/month) and chart type
 * (bar/line) entirely client-side. `initial` sets the view shown on load.
 *
 * @param {{day:object[],month:object[]}} seriesByGran
 * @param {{title?:string,theme?:string,by?:'day'|'month',chart?:'bar'|'line'}} opts
 */
export function renderGraphHtml(seriesByGran, { title = 'Conversation', theme = 'dark', by = 'day', chart = 'bar' } = {}) {
  const dark = theme !== 'light';
  const palette = dark
    ? { bg: '#000', panel: '#1c1c1e', text: '#fff', meta: '#8a8a8e', grid: 'rgba(255,255,255,0.10)', sent: '#0a7cff', recv: '#8e8e93', segBg: '#1c1c1e', segActive: '#3a3a3c', border: 'rgba(255,255,255,0.12)', tipBg: 'rgba(28,28,30,0.97)' }
    : { bg: '#f2f2f7', panel: '#fff', text: '#000', meta: '#8a8a8e', grid: 'rgba(0,0,0,0.10)', sent: '#0a7cff', recv: '#c4c4cc', segBg: '#e9e9eb', segActive: '#fff', border: 'rgba(0,0,0,0.12)', tipBg: 'rgba(255,255,255,0.97)' };

  // Pick a series for the header summary (totals are identical across grans).
  const t = totals(seriesByGran.day.length ? seriesByGran.day : seriesByGran.month);
  const all = seriesByGran.day.length ? seriesByGran.day : seriesByGran.month;
  const rangeText = all.length ? `${all[0].label} – ${all[all.length - 1].label}` : 'No messages';
  const grand = t.sent + t.received;
  const pct = (n) => (grand ? Math.round((n / grand) * 100) : 0);

  const data = JSON.stringify(seriesByGran);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Message activity</title>
<style>
  *{ box-sizing:border-box; -webkit-font-smoothing:antialiased; }
  :root{
    --bg:${palette.bg}; --panel:${palette.panel}; --text:${palette.text}; --meta:${palette.meta};
    --grid:${palette.grid}; --sent:${palette.sent}; --recv:${palette.recv};
    --seg-bg:${palette.segBg}; --seg-active:${palette.segActive}; --border:${palette.border}; --tip-bg:${palette.tipBg};
    --font:-apple-system,"SF Pro Text","SF Pro Display","Helvetica Neue",system-ui,sans-serif;
  }
  html,body{ margin:0; background:var(--bg); color:var(--text); font-family:var(--font); }
  .wrap{ max-width:1040px; margin:0 auto; padding:28px 20px 48px; }
  header h1{ margin:0 0 4px; font-size:24px; font-weight:600; }
  header .range{ color:var(--meta); font-size:14px; }
  .stats{ display:flex; flex-wrap:wrap; gap:22px; margin:18px 0 22px; }
  .stat{ display:flex; flex-direction:column; gap:2px; }
  .stat .n{ font-size:22px; font-weight:600; }
  .stat .l{ font-size:12px; color:var(--meta); text-transform:uppercase; letter-spacing:.04em; }
  .stat .l .dot{ display:inline-block; width:9px; height:9px; border-radius:50%; margin-right:5px; vertical-align:middle; }
  .controls{ display:flex; flex-wrap:wrap; gap:12px; align-items:center; margin-bottom:14px; }
  .seg{ display:inline-flex; background:var(--seg-bg); border:1px solid var(--border); border-radius:9px; padding:2px; }
  .seg button{ border:0; background:transparent; color:var(--meta); font:inherit; font-size:13px; font-weight:500;
    padding:6px 14px; border-radius:7px; cursor:pointer; }
  .seg button.active{ background:var(--seg-active); color:var(--text); box-shadow:0 1px 2px rgba(0,0,0,0.18); }
  .panel{ background:var(--panel); border:1px solid var(--border); border-radius:14px; padding:16px 10px 8px; position:relative; }
  .chart{ display:block; width:100%; }
  .chart text{ fill:var(--meta); font-size:11px; }
  .chart .grid-line{ stroke:var(--grid); stroke-width:1; }
  .chart .axis{ stroke:var(--grid); stroke-width:1; }
  .chart .hit{ fill:transparent; cursor:pointer; }
  .chart .hover-band{ fill:currentColor; opacity:0; }
  .chart .hover-band.on{ opacity:0.07; }
  .tip{ position:fixed; pointer-events:none; z-index:10; background:var(--tip-bg); color:var(--text);
    border:1px solid var(--border); border-radius:10px; padding:9px 11px; font-size:12.5px; line-height:1.5;
    box-shadow:0 6px 24px rgba(0,0,0,0.28); backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
    opacity:0; transition:opacity .08s; min-width:140px; }
  .tip .t-label{ font-weight:600; margin-bottom:4px; }
  .tip .t-row{ display:flex; justify-content:space-between; gap:18px; }
  .tip .t-row .k{ color:var(--meta); }
  .tip .t-row .dot{ display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; vertical-align:middle; }
  .tip .t-total{ border-top:1px solid var(--border); margin-top:5px; padding-top:5px; font-weight:600; }
  .empty{ text-align:center; color:var(--meta); padding:60px 0; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${esc(title)}</h1>
    <div class="range">${esc(rangeText)}</div>
  </header>
  <div class="stats">
    <div class="stat"><div class="n">${grand.toLocaleString()}</div><div class="l">Messages</div></div>
    <div class="stat"><div class="n">${t.sent.toLocaleString()}</div><div class="l"><span class="dot" style="background:var(--sent)"></span>Sent · ${pct(t.sent)}%</div></div>
    <div class="stat"><div class="n">${t.received.toLocaleString()}</div><div class="l"><span class="dot" style="background:var(--recv)"></span>Received · ${pct(t.received)}%</div></div>
  </div>
  <div class="controls">
    <div class="seg" id="seg-gran">
      <button data-gran="day">Per day</button>
      <button data-gran="month">Per month</button>
    </div>
    <div class="seg" id="seg-type">
      <button data-type="bar">Bars</button>
      <button data-type="line">Line</button>
    </div>
  </div>
  <div class="panel" id="panel"><div id="host"></div></div>
</div>
<div class="tip" id="tip"></div>
<script>
"use strict";
var DATA = ${data};
var STATE = { gran: ${JSON.stringify(by)}, type: ${JSON.stringify(chart)} };
var SVGNS = "http://www.w3.org/2000/svg";
var COLORS = { sent: getComputedStyle(document.documentElement).getPropertyValue("--sent").trim(),
               recv: getComputedStyle(document.documentElement).getPropertyValue("--recv").trim() };

function el(tag, attrs){ var e = document.createElementNS(SVGNS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
function fmt(n){ return n.toLocaleString(); }

function niceTicks(max){
  var rough = max / 5;
  var pow = Math.pow(10, Math.floor(Math.log(rough) / Math.LN10));
  var norm = rough / pow;
  var step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * pow;
  step = Math.max(1, Math.ceil(step));
  var ticks = [];
  for (var v = 0; v <= max + step * 0.5; v += step) ticks.push(Math.round(v));
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

var tip = document.getElementById("tip");
function showTip(d, x, y){
  var html = '<div class="t-label">' + d.label + '</div>'
    + '<div class="t-row"><span class="k"><span class="dot" style="background:' + COLORS.sent + '"></span>Sent</span><span>' + fmt(d.sent) + '</span></div>'
    + '<div class="t-row"><span class="k"><span class="dot" style="background:' + COLORS.recv + '"></span>Received</span><span>' + fmt(d.received) + '</span></div>'
    + '<div class="t-row t-total"><span>Total</span><span>' + fmt(d.total) + '</span></div>';
  tip.innerHTML = html;
  tip.style.opacity = "1";
  var tw = tip.offsetWidth, th = tip.offsetHeight;
  var left = x + 14; if (left + tw > window.innerWidth - 8) left = x - tw - 14;
  var top = y - th - 12; if (top < 8) top = y + 16;
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}
function hideTip(){ tip.style.opacity = "0"; }

function draw(){
  var data = DATA[STATE.gran];
  var host = document.getElementById("host");
  host.innerHTML = "";
  if (!data || !data.length){ host.innerHTML = '<div class="empty">No messages to chart.</div>'; return; }

  var W = host.clientWidth || 900;
  var H = 460;
  var m = { top: 18, right: 14, bottom: 70, left: 52 };
  var iw = W - m.left - m.right;
  var ih = H - m.top - m.bottom;
  var n = data.length;
  var band = iw / n;

  var yMax = 1;
  for (var i = 0; i < n; i++){
    var v = STATE.type === "line" ? Math.max(data[i].sent, data[i].received) : data[i].total;
    if (v > yMax) yMax = v;
  }
  var ticks = niceTicks(yMax);
  var top = ticks[ticks.length - 1] || 1;
  function y(v){ return m.top + ih - (v / top) * ih; }
  function cx(i){ return m.left + band * i + band / 2; }

  var svg = el("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, width: W, height: H });

  // y gridlines + labels
  for (var ti = 0; ti < ticks.length; ti++){
    var yy = y(ticks[ti]);
    var line = el("line", { class: "grid-line", x1: m.left, y1: yy, x2: W - m.right, y2: yy });
    svg.appendChild(line);
    var lbl = el("text", { x: m.left - 8, y: yy + 4, "text-anchor": "end" });
    lbl.textContent = fmt(ticks[ti]);
    svg.appendChild(lbl);
  }

  // x labels (thinned so they don't overlap)
  var maxLabels = Math.max(2, Math.floor(iw / 64));
  var stepX = Math.ceil(n / maxLabels);
  for (var xi = 0; xi < n; xi += stepX){
    var tx = cx(xi);
    var xlbl = el("text", { x: tx, y: H - m.bottom + 18, "text-anchor": "end",
      transform: "rotate(-45 " + tx + " " + (H - m.bottom + 18) + ")" });
    xlbl.textContent = data[xi].label;
    svg.appendChild(xlbl);
  }

  if (STATE.type === "bar"){
    var bw = Math.max(1, Math.min(band * 0.7, 42));
    for (var bi = 0; bi < n; bi++){
      var d = data[bi];
      var x0 = cx(bi) - bw / 2;
      if (d.received > 0){
        var rh = (d.received / top) * ih;
        svg.appendChild(el("rect", { x: x0, y: y(d.received), width: bw, height: rh, fill: COLORS.recv, rx: 1.5 }));
      }
      if (d.sent > 0){
        var sh = (d.sent / top) * ih;
        svg.appendChild(el("rect", { x: x0, y: y(d.total), width: bw, height: sh, fill: COLORS.sent, rx: 1.5 }));
      }
    }
  } else {
    drawLine(svg, data, COLORS.recv, function(d){ return d.received; }, y, cx, n);
    drawLine(svg, data, COLORS.sent, function(d){ return d.sent; }, y, cx, n);
  }

  // x axis baseline
  svg.appendChild(el("line", { class: "axis", x1: m.left, y1: y(0), x2: W - m.right, y2: y(0) }));

  // hover band + per-bucket hit targets
  var hoverBand = el("rect", { class: "hover-band", x: 0, y: m.top, width: band, height: ih });
  svg.appendChild(hoverBand);
  for (var hi = 0; hi < n; hi++){
    var hit = el("rect", { class: "hit", x: m.left + band * hi, y: m.top, width: band, height: ih });
    (function(idx, rect){
      rect.addEventListener("mouseenter", function(){
        hoverBand.setAttribute("x", m.left + band * idx);
        hoverBand.classList.add("on");
      });
      rect.addEventListener("mousemove", function(ev){ showTip(data[idx], ev.clientX, ev.clientY); });
      rect.addEventListener("mouseleave", function(){ hoverBand.classList.remove("on"); hideTip(); });
    })(hi, hit);
    svg.appendChild(hit);
  }

  host.appendChild(svg);
}

function drawLine(svg, data, color, get, y, cx, n){
  var pts = [];
  for (var i = 0; i < n; i++) pts.push(cx(i) + "," + y(get(data[i])));
  svg.appendChild(el("polyline", { points: pts.join(" "), fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
  // markers (skip when too dense to stay legible)
  if (n <= 120){
    for (var j = 0; j < n; j++){
      svg.appendChild(el("circle", { cx: cx(j), cy: y(get(data[j])), r: 2.6, fill: color }));
    }
  }
}

function syncButtons(){
  var gb = document.querySelectorAll("#seg-gran button");
  for (var i = 0; i < gb.length; i++) gb[i].classList.toggle("active", gb[i].getAttribute("data-gran") === STATE.gran);
  var tb = document.querySelectorAll("#seg-type button");
  for (var k = 0; k < tb.length; k++) tb[k].classList.toggle("active", tb[k].getAttribute("data-type") === STATE.type);
}

document.getElementById("seg-gran").addEventListener("click", function(ev){
  var b = ev.target.closest("button"); if (!b) return;
  STATE.gran = b.getAttribute("data-gran"); hideTip(); syncButtons(); draw();
});
document.getElementById("seg-type").addEventListener("click", function(ev){
  var b = ev.target.closest("button"); if (!b) return;
  STATE.type = b.getAttribute("data-type"); hideTip(); syncButtons(); draw();
});

var resizeTimer = null;
window.addEventListener("resize", function(){ clearTimeout(resizeTimer); resizeTimer = setTimeout(draw, 120); });

// Hide the granularity toggle if one resolution has no data.
if (!DATA.day.length || !DATA.month.length) document.getElementById("seg-gran").style.display = "none";

syncButtons();
draw();
</script>
</body>
</html>`;
}
