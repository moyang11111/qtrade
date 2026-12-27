'use strict';
const $ = id => document.getElementById(id);
const esc = x => String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths = {
  top:'M4 20v-7h4v7m2 0V4h4v16m2 0V9h4v11M2 20h20',
  market:'M6 3v4m0 10v4M3 7h6v10H3zM17 2v3m0 9v6m-3-15h6v9h-6z',
  factors:'M3 6h6m4 0h8M3 18h11m4 0h3M3 12h2m4 0h12M9 4h4v4H9zM5 10h4v4H5zM14 16h4v4h-4z',
  test:'M3 3v17h18M6 15l5-6 4 3 6-8m-5 0h5v5',
  ai:'M12 3l2.6 6.4L21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6L12 3zM20 2v5m-2.5-2.5h5',
  update:'M20 11a8 8 0 0 0-14-5L3 9m0-6v6h6M4 13a8 8 0 0 0 14 5l3-3m0 6v-6h-6',
  date:'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16',
  arrow:'M4 12h16m-6-6 6 6-6 6',
  down:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5'
};
const icon = key => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
const pages={top:'每日优选',market:'行情',factors:'因子研究',test:'历史回测',ai:'AI 工作台'};
const colors=Array.from({length:6},(_,i)=>'var(--slice'+i+')');
const fmt=(n,d=2)=>n==null?'—':n.toFixed(d);
const pct=n=>n==null?'—':(n>0?'+':'')+fmt(100*n)+'%';
const tone=n=>n>0?'up':n<0?'down':'muted';
const signed=n=>`<span class="${tone(n)}">${pct(n)}</span>`;
const money=n=>n.toLocaleString('zh-CN',{maximumFractionDigits:2});
const group=(label,content='')=>`<div class="line"><h2>${label}</h2>${content}</div>`;
const button=(action,text,cls='soft')=>`<button data-act="${action}" class="${cls}">${text}</button>`;
const stock=(code,name)=>`<div class="stock">${esc(name)}<small>${code}</small></div>`;
const tabs=(list,active)=>`<div class="tabs">${Object.entries(list).map(([key,v])=>button(key,v,active===key?'on':'')).join('')}</div>`;
const card=html=>`<section class="glass panel">${html}</section>`;
const table=(head,rows,extra='')=>`<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>${extra}`;
const row=(code,content)=>`<tr tabindex="0" data-stock="${code}">${content}</tr>`;
const header=items=>items.map(x=>`<th>${x}</th>`).join('');
const sum=m=>Object.values(m).reduce((a,b)=>a+Math.abs(b),0);
const keys=Object.keys;
const options=(values,current)=>values.map(v=>`<option ${v===current?'selected':''}>${esc(v)}</option>`).join('');
let data,draft,page='top',report,chart,detailChart,toastTimer,loading=false;
let filter='all',order=5,direction=-1,pageNo=0,search='',tradePage=0,settings={},selected='every';
const modal=$('modal');
const themeButton=$('theme');
const root=document.documentElement;
const cssColor=name=>getComputedStyle(root).getPropertyValue('--'+name).trim();
function applyTheme(value){
  root.dataset.theme=value;
  const dark=value==='dark';
  themeButton.title=dark?'切换到白橙主题':'切换到黑紫主题';
  themeButton.setAttribute('aria-label',themeButton.title);
  if(chart&&report){
    const range=chart.timeScale().getVisibleLogicalRange();
    chart.remove();
    drawReport();
    if(range)chart.timeScale().setVisibleLogicalRange(range);
  }
}
let initial='light';
if(window.qtradeDesktop?.setTheme){
  if(matchMedia('(prefers-color-scheme: dark)').matches)initial='dark';
}else{
  try{if(localStorage.getItem('studio-theme')==='dark')initial='dark'}catch{}
}
applyTheme(initial);
themeButton.onclick=async()=>{
  const next=root.dataset.theme==='dark'?'light':'dark';
  applyTheme(next);
  try{
    if(window.qtradeDesktop?.setTheme){
      if(!await window.qtradeDesktop.setTheme(next))throw Error();
    }else localStorage.setItem('studio-theme',next);
  }catch{notice('主题已切换，本次设置未保存')}
};

$('calendar').insertAdjacentHTML('afterbegin',icon('date'));
$('nav').innerHTML=Object.entries(pages).map(([k,v])=>button(k,icon(k)+v,'')).join('');
$('update').innerHTML=icon('update')+'更新行情';

function notice(message){
  $('toast').textContent=message;
  $('toast').hidden=false;
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$('toast').hidden=true,4000);
}
async function api(body){
  const response=await fetch('/api/studio',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();
  if(!response.ok)throw Error(result.message||'请求失败');
  return result;
}
async function load(date,mix,target=page){
  if(loading)return;
  loading=true;
  $('view').style.opacity='.65';
  try{
    const previous=data?.dates.at(-1);
    data=await api({date,mix});
    if(previous && previous!==data.dates.at(-1)){comparison=null;analysis='';researchError=''}
    draft={...data.mix};
    report=null;pageNo=0;
    settings={start:data.dates[Math.max(0,data.dates.indexOf(data.date)-60)],end:data.date,
      capital:settings.capital||100000,fee:settings.fee??5};
    page=target;
    $('date').innerHTML=options(data.dates.slice().reverse(),data.date);
    render();
  }catch(e){
    if(data){$('date').value=data.date;notice(e.message)}
    else $('view').innerHTML=card(`<div class="empty">${esc(e.message)}　${button('retry','重新加载')}</div>`);
  }finally{loading=false;$('view').style.opacity=''}
}
function render(){
  if(!data)return;
  chart?.remove();chart=null;
  for(const b of $('nav').children)b.classList.toggle('on',b.dataset.act===page);
  $('title').textContent=pages[page];
  showFreshness();
  $('prev').disabled=data.date===data.dates[0];
  $('next').disabled=data.date===data.dates.at(-1);
  $('view').innerHTML=({top:home,market:quotes,factors:editor,test:backtest,ai:workbench})[page]();
  if(page==='ai'){
    $('aiKey').value=provider.key;
    for(const el of $('view').querySelectorAll('[data-config],[data-act="mineLocal"],[data-act="mineAI"],[data-act="analyze"],[data-act="localResearch"],[data-act="forget"]'))el.disabled=researching;
  }
  if(page==='market')quoteRows();
  if(page==='top')showScreen(data);
  if(page==='test'&&report)drawReport();
}
function spark(prices){
  const p=prices.filter(x=>x!=null);
  if(p.length<2)return '—';
  const low=Math.min(...p),high=Math.max(...p);
  const points=p.map((x,i)=>[i*92/(p.length-1),26-(x-low)*22/(high-low||1)].map(v=>v.toFixed(1)).join(',')).join(' ');
  return `<svg width="95" height="31" viewBox="-1 0 95 31" class="${tone(p.at(-1)-p[0])}" aria-label="近20日走势">
    <polygon points="0,30 ${points} 92,30" fill="currentColor" opacity=".08"/>
    <polyline points="${points}" stroke="currentColor" stroke-linejoin="round" stroke-width="1.6" fill="none"/></svg>`;
}
function summary(){
  const m=data.mix,total=sum(m);
  let offset=0;
  const slices=keys(m).map((k,i)=>{
    const w=Math.abs(m[k])/total*100;
    const circle=`<circle cx="60" cy="60" r="51" pathLength="100" fill="none" stroke="${colors[i%6]}" stroke-width="13" stroke-dasharray="${Math.max(.1,w-.55)} 100" stroke-dashoffset="${-offset}"/>`;
    offset+=w;
    return circle;
  }).join('');
  const name=keys(data.saved).find(n=>JSON.stringify(data.saved[n])===JSON.stringify(m));
  return group('当前组合',button('factors','编辑 '+icon('factors'),'link'))+
    (name?`<h3>${esc(name)}</h3>`:'')+`<div class="mix"><div class="ring"><svg viewBox="0 0 120 120">${slices}</svg>
    <div><strong>${keys(m).length}</strong><small>因子</small></div></div><div class="legend">${keys(m).map((k,i)=>
    `<div class="line"><span><i class="dot" style="background:${colors[i%6]}"></i>${data.factors[k][0]} ${m[k]>0?'↑':'↓'}</span><b>${fmt(Math.abs(m[k])/total*100,1).replace(/\.0$/,'')}%</b></div>`).join('')}</div></div>`;
}
function breadth(){
  const n=data.market.length,u=data.market.filter(r=>r[3]>0).length,d=data.market.filter(r=>r[3]<0).length;
  return card(group('市场宽度 · '+esc(data.regime),'<small>收盘涨跌</small>')+`
    <div class="line spread"><span class="up"><b class="big">${money(u)}</b> 涨</span><span class="down">跌 <b class="big">${money(d)}</b></span></div>
    <div class="breadth"><i style="flex:${u};background:#ec7464"></i><i style="flex:${n-u-d};background:var(--neutral)"></i><i style="flex:${d};background:#51ad97"></i></div>
    <div class="line"><small>平盘或无前收 ${n-u-d} 只</small>${button('market','全部行情 '+icon('arrow'),'link')}</div>`);
}
function home(){
  const rows=data.order.map(code=>data.market.find(r=>r[0]===code));
  return `<div class="grid"><section class="glass table ranking">${group('评分观察 <span class="pill">TOP 10</span>',`<small>已评分 ${money(data.eligible)} 只</small> ${button('review','选股复盘','soft')}`)}
    ${table('<th>排名</th><th class="left">股票</th><th>收盘价</th><th>涨跌幅</th><th class="optional">量比</th><th>近 20 日</th><th>综合分</th>',
      rows.map(([c,n,p,r,v,s],i)=>row(c,`<td><span class="rank ${i<3?'medal':''} ${i===0?'first':''}">${i+1}</span></td>
      <td class="left">${stock(c,n)}</td><td>${fmt(p)}</td><td>${signed(r)}</td><td class="optional">${fmt(v)}</td><td>${spark(data.top[c])}</td>
      <td><div class="score"><span class="track"><i style="width:${s}%"></i></span><b>${fmt(s)}</b></div></td>`)).join(''),
      rows.length===10?'':'<div class="empty">此日可评分股票不足十只，请切换日期或调整组合。</div>')}</section>
    <div class="stack side">${card(summary()+'<button class="link screenStatus" id="screenStatus" data-act="rolling">正在验证当前组合…</button>'+button('test',icon('test')+' 回测该组合','primary wide'))}${breadth()}
    ${card(group('当日因子观察',button('factors','查看因子库','link'))+`<small>近 20 日排名相关性 · 按绝对值排序</small>
    ${rankedFactors().filter(k=>data.factors[k][3]!=null).slice(0,3).map(k=>`<div class="line" style="margin-top:11px"><span>${data.factors[k][0]}</span>${ic(k)}</div>`).join('')||'<p class="note">暂无足够历史</p>'}`)}</div></div>`;
}
function quotes(){
  return `<section class="glass table">${group('<input class="limit" id="search" placeholder="搜索代码或名称" aria-label="搜索股票" value="'+esc(search)+'">',tabs({all:'全部',up:'上涨',down:'下跌'},filter))}<div id="quotes"></div></section>`;
}
function pager(i,n,size,prefix){
  return `<div class="line" style="padding:12px 20px"><small>共 ${money(n)} 条</small><div class="group">
    <button data-act="${prefix}-" ${!i?'disabled':''}>上一页</button>${i+1} / ${Math.max(1,Math.ceil(n/size))}
    <button data-act="${prefix}+" ${(i+1)*size>=n?'disabled':''}>下一页</button></div></div>`;
}
function quoteRows(){
  const list=data.market.filter(r=>(r[0]+r[1]).toLowerCase().includes(search.trim().toLowerCase())&&(filter==='all'||tone(r[3])===filter));
  list.sort((a,b)=>a[order]==null?Number(b[order]!=null):b[order]==null?-1:direction*(order===0?a[0].localeCompare(b[0]):a[order]-b[order]));
  $('quotes').innerHTML=table([[0,'股票'],[2,'收盘价'],[3,'涨跌幅'],[6,'成交量（万股）'],[4,'量比'],[5,'综合分']].map(([i,s])=>
    `<th data-sort="${i}">${s} ${order===i?direction>0?'↑':'↓':'↕'}</th>`).join(''),
    list.slice(pageNo*15,pageNo*15+15).map(([c,n,p,r,v,s,q])=>row(c,`<td>${stock(c,n)}</td><td>${fmt(p)}</td><td>${signed(r)}</td><td>${fmt(q/10000)}</td><td>${fmt(v)}</td><td>${fmt(s)}</td>`)).join(''),
    list.length?pager(pageNo,list.length,15,'q'):'<div class="empty">未找到匹配股票</div>');
}
function rankedFactors(){
  return keys(data.factors).sort((a,b)=>Math.abs(data.factors[b][3]||0)-Math.abs(data.factors[a][3]||0));
}
function ic(k){
  const v=data.factors[k][3];
  return `<b class="${tone(v)}">${v>0?'+':''}${fmt(v,4)}</b>`;
}
function screened(k){
  const a=data.factors[k];
  return Math.abs(a[3]||0)>=.03&&a[4]>=data.market.length*.8;
}
function editor(){
  return `<div class="grid editor"><section class="glass table">${group('每日因子库',button('health','因子健康度','link')+tabs({every:'全部因子',screen:'当日筛选'},selected))}
    ${table('<th>因子</th><th>覆盖股票</th><th>排名相关性</th><th>近期方向</th>',
    rankedFactors().filter(k=>selected!=='screen'||screened(k)).map(k=>{
      const [name,desc,,v,count]=data.factors[k];
      return `<tr class="${k in draft?'active':''}"><td><label class="group"><input type="checkbox" data-factor="${k}" ${k in draft?'checked':''}><span>${name}<small style="display:block">${desc}</small></span></label></td>
        <td>${money(count)}</td><td>${ic(k)}</td><td>${v==null||v===0?'—':v>0?'越大越优':'越小越优'}</td></tr>`;
    }).join('')||'<tr><td colspan="4">暂无符合条件的因子</td></tr>')}
    <div class="panel note">每日筛选采用近 20 个已结算交易日的平均 Rank IC，绝对值 ≥ 0.03 且当日覆盖 ≥ 80%。从筛选页新勾选的因子默认采用近期方向。Rank IC 衡量因子与下一开盘至再下一开盘收益的排名相关性，正负表示方向。筛选阈值为研究默认值，未经样本外验证。</div></section>
    <div class="stack">${card(group('组合配置',button('equal','等权','link'))+`
    <div id="weights">${keys(draft).map(k=>`<div class="line edit"><span>${data.factors[k][0]}</span><div class="group">
      <button data-flip="${k}" class="soft" title="切换因子方向">${draft[k]>0?'↑ 高':'↓ 低'}</button><input type="number" min="1" max="100" step="1" data-weight="${k}" value="${Math.abs(draft[k])}" aria-label="${data.factors[k][0]}权重">
      <button data-remove="${k}" aria-label="移除${data.factors[k][0]}">×</button></div></div>`).join('')||'<p class="note spread">请勾选至少一个因子</p>'}</div>
    <p class="note spread">↑ 偏好高值，↓ 偏好低值。权重按比例归一，按当日百分位加权评分。缺少任一所选因子的股票不参评。</p>
    ${button('apply','计算每日前十 '+icon('arrow'),'primary wide')}
    <div class="line" style="margin-top:10px">${button('save','保存组合','soft')}${button('replay','回测组合 '+icon('test'),'soft')}</div>`)}
    ${card(group('我的组合',button('reset','恢复默认','link'))+keys(data.saved).map(n=>`<div class="line edit"><button class="link" style="white-space:normal;overflow-wrap:anywhere" data-pick="${esc(n)}">${esc(n)}</button><button data-delete="${esc(n)}" aria-label="删除组合">×</button></div>`).join('')+(keys(data.saved).length?'':'<p class="note">保存后可在这里切换组合。</p>'))}</div></div>`;
}

function backtest(){
  const dates=data.dates.slice(0,data.dates.indexOf(data.date)+1);
  const form=group('回测设置',tabs({m20:'20 日',m60:'60 日',m120:'120 日'},''))+`
    <form id="run"><div class="fields">
    <label class="field">信号起日<select name="start">${options(dates,settings.start)}</select></label>
    <label class="field">结束日<select name="end">${options(dates,settings.end)}</select></label>
    <label class="field">初始资金（元）<input type="number" name="capital" min="10000" max="100000000" required value="${settings.capital}"></label>
    <label class="field">单边费率（基点）<input type="number" name="fee" step="0.1" min="0" max="100" required value="${settings.fee}"></label>
    </div><button class="primary wide">${icon('test')} 运行历史回测</button></form>`;
  const rules=`<div class="note"><b>回测规则</b><p>固定本次因子方向与权重。每天收盘评分，次日开盘等额买入前十，再下一交易日开盘卖出。100 股起买，单边 5 基点即 0.05%。</p>
    <details><summary>成交假设与局限</summary>不足十只不建仓。开盘较前收上涨至少 9.5% 时不买，跌幅至少 9.5% 时不卖，缺行情延后卖出。期末未平仓按最近可得开盘价估值。基准为可比股票开盘至开盘的等权收益，不计费用。<br>使用本地前复权日线及当前快照股票池，历史覆盖不齐，存在幸存者偏差。费率为综合估计，不单算滑点、税费或分板块涨跌停。按所选日筛出因子后回看过去，存在事后选择偏差。</details></div>`;
  const result=report?reportView():card(`<div class="empty"><h2>查看组合历史表现</h2><p class="spread">设置日期和资金后运行，查看收益曲线、最大回撤和成交明细。</p>
    ${button('runNow','运行回测 '+icon('arrow'),'primary')}</div>`);
  return `<div class="grid"><div class="stack">${result}</div><div class="stack side">${card(form)+card(group('滚动验证')+note('近 120 日研究，随后 20 日验证。按独立区间比较组合。')+button('rolling','验证当前快照','soft wide')+button('archive','长周期 · 独立历史库','soft wide'))}${card(summary()+rules)}</div></div>`;
}
function metrics(items){
  return '<div class="metrics">'+Object.entries(items).map(([k,v])=>`<div><small>${k}</small><strong>${v}</strong></div>`).join('')+'</div>';
}
function reportView(){
  const {curve,final,drawdown,wins,trades,skipped,open_positions}=report;
  const [,ret,base]=curve.at(-1);
  return card(group('组合表现',`<small>${curve[0][0]} 至 ${curve.at(-1)[0]}</small>`)+metrics({
    '累计收益':signed(ret),'最大回撤':signed(drawdown),'交易胜率':trades.length?fmt(wins*100/trades.length,1)+'%':'—','期末权益（元）':money(final)
  })+`<div class="group"><span><i class="dot" style="background:var(--curve)"></i>组合 ${signed(ret)}</span>
    <span><i class="dot" style="background:var(--benchmark)"></i>等权基准 ${signed(base)}</span></div>
    <div id="curve" class="chart"></div><div class="hint" id="cross"></div>
    <small>已平仓 ${trades.length} 笔　跳过买入 ${skipped} 次　未平仓 ${open_positions.length} 只 ${open_positions.join(' ')}</small>`)+
    `<section class="glass table">${group('成交明细',button('csv',icon('down')+'导出 CSV'))}<div id="trades"></div></section>`;
}
function tradeRows(){
  const rows=report.trades.slice(tradePage*10,tradePage*10+10);
  $('trades').innerHTML=table(header(['股票','信号日','买入日','卖出日','股数','买价','卖价','净收益']),
    rows.map(([s,a,b,c,n,,buy,sell,qty,r])=>`<tr><td>${stock(c,n)}</td><td>${s}</td><td>${a}</td><td>${b}</td><td>${qty}</td><td>${fmt(buy,3)}</td><td>${fmt(sell,3)}</td><td>${signed(r)}</td></tr>`).join(''),
    pager(tradePage,report.trades.length,10,'t'));
}
function exportCsv(){
  const rows=[['信号日','买入日','卖出日','股票代码','名称','分数','买价','卖价','股数','扣费收益率'],...report.trades];
  const lines=rows.map(row=>row.map(v=>{
    const s=typeof v==='string'&&/^[\s=+@-]/.test(v)?"'"+v:String(v);
    return '"'+s.replaceAll('"','""')+'"';
  }).join(','));
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  a.download='QTrade-'+settings.start+'-'+settings.end+'.csv';
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function makeChart(id){
  return LightweightCharts.createChart($(id),{autoSize:true,
    layout:{background:{color:'transparent'},textColor:cssColor('axis'),fontSize:11},
    localization:{locale:'zh-CN',dateFormat:'yyyy-MM-dd'},rightPriceScale:{borderVisible:false},
    timeScale:{borderVisible:false},grid:{vertLines:{visible:false},horzLines:{color:cssColor('grid')}}});
}
function drawReport(){
  tradeRows();
  chart=makeChart('curve');
  const series=[cssColor('curve'),cssColor('benchmark')].map((color,i)=>{
    const line=chart.addLineSeries({color,lineWidth:2,priceLineVisible:false,lastValueVisible:false,
      priceFormat:{type:'custom',minMove:.0001,formatter:pct}});
    line.setData(report.curve.map(point=>({time:point[0],value:point[i+1]})));
    return line;
  });
  chart.timeScale().fitContent();
  chart.subscribeCrosshairMove(p=>{
    $('cross').textContent=p.time?p.time+'　组合 '+pct(p.seriesData.get(series[0])?.value)+'　等权基准 '+pct(p.seriesData.get(series[1])?.value):'移动鼠标查看每日累计收益';
  });
}
function popup(title,html,compact=false){
  modal.classList.toggle('compact',compact);
  modal.innerHTML=group(title,button('close','关闭','link'))+html;
  modal.showModal();
}
modal.onclose=()=>{detailChart?.remove();detailChart=null;modal.innerHTML=''};
async function detail(code){
  if(modal.open)return;
  const [,name,price,r,,score]=data.market.find(x=>x[0]===code);
  const mix=data.mix;
  const {bars,factors,study}=await api({symbol:code,date:data.date,mix,asof:data.dates.at(-1)});
  if(modal.open)return;
  const pieces=keys(mix).map(k=>{
    const w=Math.abs(mix[k])/sum(mix);
    const rank=factors[k]==null?null:mix[k]>0?factors[k]:100-factors[k];
    return `<tr><td>${data.factors[k][0]} ${mix[k]>0?'↑':'↓'}</td><td>${fmt(rank)}</td><td>${fmt(w*100,1)}%</td><td>${rank==null?'—':fmt(rank*w)}</td></tr>`;
  });
  popup(esc(name)+'　<small>'+code+' · 日 K · 前复权</small>',
    metrics({'收盘价':fmt(price),'当日涨跌':signed(r),'综合评分':fmt(score),'行情日期':data.date})+
    '<div class="hint" id="ohlc"></div><div id="kline" class="chart"></div>'+
    table(header(['因子','方向调整后分数','权重','贡献分']),pieces.join(''))+stockStudy(study)+
    note('点击下方分析会向工作台配置的模型发送个股分位、形态和高开统计，不含股票代码和名称。')+
    '<button id="stockAnalysis" data-act="describe" class="soft">AI 解读统计</button><p class="note" id="stockText"></p>');
  $('stockAnalysis').summary={study,factors};
  detailChart=makeChart('kline');
  const up=cssColor('red'),down=cssColor('green');
  const candles=detailChart.addCandlestickSeries({upColor:up,downColor:down,wickUpColor:up,wickDownColor:down,borderVisible:false});
  candles.setData(bars.map(([time,open,high,low,close])=>({time,open,high,low,close})));
  candles.priceScale().applyOptions({scaleMargins:{top:.08,bottom:.27}});
  const volume=detailChart.addHistogramSeries({priceFormat:{type:'volume'},priceScaleId:'vol',lastValueVisible:false,priceLineVisible:false});
  volume.priceScale().applyOptions({scaleMargins:{top:.8,bottom:0}});
  volume.setData(bars.map(([time,o,,,c,value])=>({time,value,color:(c>=o?up:down)+'80'})));
  detailChart.timeScale().setVisibleLogicalRange({from:Math.max(-1,bars.length-100),to:bars.length+1});
  function hover([t,o,h,l,c,v]){
    $('ohlc').textContent=t+'　开 '+fmt(o)+'　高 '+fmt(h)+'　低 '+fmt(l)+'　收 '+fmt(c)+'　成交量 '+money(v)+' 股';
  }
  hover(bars.at(-1));
  detailChart.subscribeCrosshairMove(p=>hover(bars.find(b=>b[0]===p.time)||bars.at(-1)));
}
function validate(){
  if(!keys(draft).length)throw Error('请先选择因子');
  for(const field of document.querySelectorAll('[data-weight]')){
    if(!field.value||!field.checkValidity())throw Error('权重请输入 1 至 100 的整数');
  }
}
function saveDialog(name){
  const remove=name!==undefined;
  popup(remove?'删除组合':'保存组合',`<form id="portfolio" class="spread">
    ${remove?'确认删除「'+esc(name)+'」？':'<label class="field">组合名称<input name="name" maxlength="24" required autofocus placeholder="例如 低波动量"></label>'}
    <p class="error spread" id="warning"></p><button class="primary wide">${remove?'确认删除':'保存并使用'}</button></form>`,true);
  $('portfolio').onsubmit=async e=>{
    e.preventDefault();
    const n=remove?name:new FormData(e.target).get('name').trim();
    const submit=e.submitter||e.target.querySelector('button');
    if(!remove&&Object.hasOwn(data.saved,n)&&submit.dataset.confirm!==n){
      $('warning').textContent='已存在同名组合，再次点击将覆盖该组合。';submit.dataset.confirm=n;return;
    }
    try{
      submit.disabled=true;
      const result=await api({action:remove?'delete':'save',name:n,mix:draft});
      data.saved=result.saved;modal.close();
      if(remove)render();else await load(data.date,draft,'top');
      notice(remove?'已删除组合':'组合已保存在本机');
    }catch(err){$('warning').textContent=err.message}finally{submit.disabled=false}
  };
}
async function runTest(){
  if(loading)return;
  const form=$('run');
  if(!form.reportValidity())return;
  const v=Object.fromEntries(new FormData(form));
  settings={...v,capital:+v.capital,fee:+v.fee};
  try{
    loading=true;
    form.querySelector('button').textContent='计算中…';
    report=await api({action:'backtest',...settings,mix:data.mix,asof:data.dates.at(-1)});
    tradePage=0;
  }catch(err){report=null;notice(err.message)}
  finally{loading=false;render()}
}
$('view').onsubmit=e=>{e.preventDefault();runTest()};
$('view').oninput=e=>{
  const el=e.target,k=el.dataset.weight;
  if(el.dataset.config){
    const field=el.dataset.config;
    if(field==='endpoint'||field==='protocol'){provider.key='';$('aiKey').value=''}
    provider[field]=el.value;
  }
  if(el.id==='search'){search=el.value;pageNo=0;quoteRows()}
  if(k&&el.value&&el.validity.valid)draft[k]=Math.sign(draft[k])*Number(el.value);
  if(el.form?.id==='run'){
    settings[el.name]=el.type==='number'?Number(el.value):el.value;
    if(report){report=null;document.querySelector('#view .stack').innerHTML=card('参数已改变，请重新运行回测。');chart?.remove();chart=null}
  }
};
$('view').onchange=e=>{
  const el=e.target,k=el.dataset.factor;
  if(k){
    if(el.checked)draft[k]=25*(selected==='screen'?Math.sign(data.factors[k][3]):data.factors[k][2]);else delete draft[k];
    render();
  }
};
function chooseDay(date){
  if(!data||loading){if(data)$('date').value=data.date;return}
  if(page==='factors'&&keys(draft).length)load(date,draft);else load(date,data.mix);
}
$('date').onchange=e=>chooseDay(e.target.value);
$('prev').onclick=()=>chooseDay(data.dates[data.dates.indexOf(data.date)-1]);
$('next').onclick=()=>chooseDay(data.dates[data.dates.indexOf(data.date)+1]);
document.onkeydown=e=>{if(e.key==='Enter'&&e.target.dataset.stock)e.target.click()};
document.onclick=async e=>{
  const el=e.target.closest('button,[data-stock],[data-sort]');
  if(!el)return;
  const {act,stock:code,flip,remove,pick,sort}=el.dataset;
  if(!act&&Object.keys(el.dataset).length===0)return;
  if(act==='close'){modal.close();return}
  if(loading)return;
  if(act==='retry')return load();
  if(['track','review','health','rolling','archive'].includes(act))return inspect(act);
  if(act==='describe')return describeStock();
  if(act==='mineAI'||act==='mineLocal')return discover(act==='mineAI');
  if(!data)return;
  try{
    if(act==='forget'){Object.assign(provider,{key:'',endpoint:'',model:'',protocol:'chat'});return render()}
    if(act==='localResearch'||act==='analyze')return research(act==='analyze');
    if(['useWinner','editWinner','chooseMix','replayWinner'].includes(act)){
      const mix=comparison.results[Number(el.dataset.index||0)].mix;
      if(act==='replayWinner'){
        await load(data.date,mix,'test');
        if(!comparison)return notice('行情已变更，请重新比较');
        if(page!=='test')return;
        settings={start:comparison.split,end:comparison.end,fee:5,capital:100000};
        render();return runTest();
      }
      return load(data.date,mix,act==='useWinner'?'top':'factors');
    }
    if(code)return await detail(code);
    if(sort){direction=order===+sort?-direction:-1;order=+sort;pageNo=0;return quoteRows()}
    if(flip)draft[flip]*=-1;
    else if(remove)delete draft[remove];
    else if(pick!==undefined)draft={...data.saved[pick]};
    else if(el.dataset.delete!==undefined)return saveDialog(el.dataset.delete);
    else if(act==='equal')keys(draft).forEach(k=>draft[k]=50*Math.sign(draft[k]));
    else if(act==='reset')draft={...data.default};
    else if(act==='apply'||act==='replay'||act==='save'){
      validate();
      if(act==='save')return saveDialog();
      return load(data.date,draft,act==='apply'?'top':'test');
    }else if(act in pages){
      if(page==='factors'&&act!=='factors'&&keys(draft).length&&JSON.stringify(data.mix)!==JSON.stringify(draft)){
        validate();return load(data.date,draft,act);
      }
      page=act;
    }else if(['all','up','down'].includes(act)){filter=act;pageNo=0}
    else if(['every','screen'].includes(act))selected=act;
    else if(['q+','q-'].includes(act)){pageNo+=act==='q+'?1:-1;return quoteRows()}
    else if(['t+','t-'].includes(act)){tradePage+=act==='t+'?1:-1;return tradeRows()}
    else if(['m20','m60','m120'].includes(act)){
      settings.end=data.date;settings.start=data.dates[Math.max(0,data.dates.indexOf(data.date)-Number(act.slice(1)))];report=null;
    }else if(act==='runNow')return runTest();
    else if(act==='csv')return exportCsv();
    else return;
    render();
    if(act in pages)window.scrollTo(0,0);
  }catch(err){notice(err.message)}
};

let updating=false,pollTimer,pollSeq=0,syncStatus;
function showFreshness(){
  if(!data)return;
  const p=syncStatus,target=p?.trade_date;
  let text='收盘数据';
  if(data.date!==data.dates.at(-1))text='历史收盘';
  else if(updating)text=target?'正在同步至 '+target:'正在核对交易日';
  else if(!p||p.reason==='calendar_unavailable')text='交易日待核实';
  else if(['failure','aborted','timed_out'].includes(p.state))text='同步未完成 · 显示上次收盘';
  else if(target>data.date)text='待同步至 '+target;
  else if(p.state==='success'&&p.current_complete_date===data.date&&target===data.date)text='最新收盘';
  $('subtitle').textContent=text+'  ·  '+money(data.market.length)+' 只股票';
}
async function refresh(start=false){
  clearTimeout(pollTimer);
  const seq=++pollSeq,box=$('progress');
  if(start){updating=true;$('update').disabled=true;box.hidden=false;box.textContent='正在启动更新…'}
  try{
    const opt=start?{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}:{};
    const res=await fetch('/api/update/run'+(start?'':'/status'),opt);
    const p=await res.json();
    if(seq!==pollSeq)return;
    if(p.reason==='status_unavailable')throw Error();
    syncStatus=p;
    if(['running','accepted'].includes(p.state)||res.status===409){
      updating=true;
      const x=p.cloud_progress||p.stock_progress||{};
      const done=!p.cloud_progress&&Number.isInteger(x.pending)?x.total-x.pending:x.completed;
      const percent=x.total>0&&Number.isFinite(done)?Math.max(0,Math.min(100,Math.floor(100*done/x.total))):null;
      const stage=({factors:'正在计算因子',decision:'正在生成评分',sync:'正在校验快照'})[p.step];
      const label=p.cloud_progress?'云端快照':stage||(p.trade_date?'正在更新行情':'正在核对交易日');
      const indeterminate=percent==null||(stage&&!p.cloud_progress);
      const count=!stage&&!p.cloud_progress&&percent!=null?' · '+done+'/'+x.total+' 只':'';
      box.hidden=false;
      box.innerHTML=label+(p.trade_date?' '+esc(p.trade_date):'')+count+(indeterminate?'…':' · '+percent+'%')+'<progress max="100" '+(indeterminate?'':'value="'+percent+'"')+'></progress>';
    }else{
      box.hidden=true;
      const finished=updating;
      updating=false;
      if(finished){
        const msg={success:'行情更新完成',portal_success:'行情已更新，完整快照待确认',failure:'更新失败，保留上次数据',timed_out:'更新超时',aborted:'已停止更新'};
        notice(({before_cutoff:'收盘数据可在 15:30 后更新',already_success:'当日行情已更新',not_trading_day:'非交易日'})[p.reason]||msg[p.state]||'暂时没有可用更新');
      }
      if(p.state==='success'&&p.current_complete_date&&(!data||p.current_complete_date>data.dates.at(-1))){
        if(!loading&&!modal.open){
          const date=data&&data.date!==data.dates.at(-1)?data.date:undefined;
          await load(date,page==='factors'&&sum(draft)?draft:data?.mix);
        }
      }
    }
  }catch{
    syncStatus=null;
    if(updating){box.hidden=false;box.textContent='连接暂时中断，正在恢复进度…'}
  }finally{
    if(seq===pollSeq){
      showFreshness();
      $('update').disabled=updating;
      const pending=syncStatus?.current_complete_date>data?.dates.at(-1);
      pollTimer=setTimeout(refresh,updating||loading||pending||!syncStatus?2200:15000);
    }
  }
}
$('update').onclick=()=>refresh(true);
load();
refresh();
