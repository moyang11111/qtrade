'use strict';

const mixName = mix => keys(mix).map(k=>esc(data.factors[k]?.[0]||k)+(mix[k]>0?'↑':'↓')+
  fmt(100*Math.abs(mix[k])/sum(mix),0)+'%').join(' · ');
const rate = x => x==null?'—':fmt(100*x,1)+'%';
const note = text => '<p class="note spread">'+text+'</p>';
function ledger(result){
  function history(records){
    const days=records.filter(x=>x[1]?.n);
    const n=days.reduce((a,x)=>a+x[1].n,0);
    const up=days.reduce((a,x)=>a+x[1].up,0);
    let streak=0,worst=0;
    for(const x of records){
      streak=x[1]?.gain<0?streak+1:0;
      worst=Math.max(streak,worst);
    }
    return metrics({'已验证天数':days.length,'上涨 / 有效':up+' / '+n,'次日上涨率':rate(n?up/n:null),'最长连亏':worst+' 天'})+
      table(header(['信号日 / 名单','次日上涨','高开率','次日涨幅','日内收益','超额','3日','5日']),
      records.map(x=>{
        const d=x[1], detail=x.codes.map((c,j)=>'<div class="line"><span>'+c+'　'+esc(data.market.find(r=>r[0]===c)?.[1]||'')+
          '</span><b>'+fmt(x.scores[j])+'　'+signed(d?.details?.[c])+'</b></div>').join('');
        return '<tr><td><details><summary>'+esc(x.day)+'</summary><small>'+mixName(x.mix)+'<br>可评分 '+x.size+
          (x.saved?'<br>留档 '+esc(x.saved.slice(0,16).replace('T',' ')):'')+'</small>'+detail+'</details></td><td>'+
          (d?d.up+'/'+d.n:'待验证')+'</td><td>'+rate(d?.gap)+'</td><td>'+signed(d?.gain)+'</td><td>'+signed(d?.intraday)+
          '</td><td>'+signed(d?.n?d.gain-d.benchmark:null)+'</td><td>'+signed(x[3]?.gain)+'</td><td>'+signed(x[5]?.gain)+'</td></tr>';
      }).join('')||'<tr><td colspan="8">暂无记录</td></tr>');
  }
  popup('选股复盘',group('每日留档',button('track','从下一份名单跟踪当前组合'))+
    note('跟踪中　'+mixName(result.tracked)+'。已保存的名单、分数和已结算结果不会因更换组合而改变。')+
    history(result.records)+note('点击日期展开名单。次日涨幅按收盘到收盘计算，日内为次日开盘到收盘，超额相对当日可比股票等权。3、5 日为累计收盘涨幅。均未扣费，缺价不补。')+
    '<details><summary>历史模拟 · 当前组合近 20 个信号日</summary>'+note('使用当前配置回看历史，可能存在事后选择偏差，单独统计。')+history(result.replay)+'</details>');
}
function diagnostics(h){
  const body=keys(h.rows).map(k=>{
    const r=h.rows[k];
    return '<tr><td>'+esc(data.factors[k][0])+'</td><td>'+r.status+'</td><td>'+fmt(r.short,3)+'</td><td>'+fmt(r.medium,3)+
      '</td><td>'+fmt(r.long,3)+'</td><td>'+fmt(r.icir)+'</td><td>'+rate(r.stability)+'</td><td>'+signed(r.spread)+
      '</td><td>'+signed(r.net)+'</td><td>'+esc(data.factors[r.peer]?.[0]||'—')+' '+fmt(r.similarity)+'</td></tr>';
  }).join('');
  popup('因子健康度 · '+data.date,group(esc(h.regime),keys(h.mix).length?button('dynamic','加载动态权重'):'暂无合格动态组合')+
    note(keys(h.mix).length?mixName(h.mix):'至少需要两个通过筛选且相关性不过高的因子。')+
    table(header(['因子','状态','20日 IC','60日','120日','ICIR','同向率','分组差','扣费收益','最相似 / |ρ|']),body)+
    note('状态反映相关性方向及强度，稳定也可能亏损。同向率为近120个已结算样本中与长期 IC 同号的比例。分组差为最高与最低各20%组的日均收益差。扣费收益是按当前长期方向回看近120日的单因子结果，含事后选择。')+
    note('动态权重根据三个窗口及同类行情的 IC 生成，过滤 |ρ| ≥ 0.85 的重复因子。该筛选未保证未来盈利，加载后可在组合配置中调整。'));
  modal.querySelector('[data-act=dynamic]')?.addEventListener('click',()=>{
    modal.close();draft={...h.mix};page='factors';render();
  });
}
function qualifies(r,total){
  return r.count>=3 && r.count===total && r.gain>0 && r.excess>0 && r.wins>r.count/2;
}
async function showScreen(current){
  const box=$('screenStatus');
  if(!box||!current)return;
  try{
    if(!current.screen)current.screen=await api({action:'rolling',date:current.date,asof:current.dates.at(-1),mix:current.mix});
    const r=current.screen.summary[0],n=current.screen.periods.length;
    const label=qualifies(r,n)?'通过快照观察门槛':'未通过快照观察门槛';
    box.textContent=label+' · '+n+' 段中跑赢 '+r.wins+' 段，平均收益 '+pct(r.gain);
  }catch{box.textContent='暂无完整滚动验证 · 仅展示评分'}
}
function rollingReport(result,archive){
  const last=result.periods.at(-1), rows=result.summary;
  const ok=rows.filter(r=>qualifies(r,result.periods.length));
  const periods=result.periods.slice().reverse();
  popup(archive?'独立历史库 · 长周期验证':'滚动验证 · 快照股票池',
    group(ok.length?'通过观察门槛 · '+ok.map(x=>esc(x.name)).join('、'):'暂无合格组合',
      '<small>'+result.periods[0].start+' 至 '+last.end+'</small>')+
    note('每段以 10 万元独立模拟 20 个交易日，单边 5 基点。至少 3 段，全部有成交，平均收益及平均超额均为正且过半跑赢才通过。')+
    table(header(['方案','有效段','跑赢','平均收益','平均超额','最差段回撤']),rows.map(r=>
      '<tr><td>'+esc(r.name)+'</td><td>'+r.count+'</td><td>'+r.wins+'</td><td>'+signed(r.gain)+'</td><td>'+signed(r.excess)+'</td><td>'+signed(r.worst)+'</td></tr>').join(''))+
    note('下表为各段超额收益。动态组合仅用该段起点已知的近 120 日统计确定权重。固定组合为事后对照，最多比较前三个不同的已保存组合。')+
    table(header(['验证区间','环境',...rows.map(x=>esc(x.name))]),periods.map(p=>
      '<tr><td><details><summary>'+p.start+' 至 '+p.end+'</summary><small>训练起点 '+p.train+'<br>'+(mixName(p.mix)||'未选出动态组合')+'</small></details></td><td>'+p.regime+
      '</td>'+p.stats.map(x=>'<td>'+signed(x?.trades?x.excess:null)+'</td>').join('')+'</tr>').join(''))+
    note((archive?'历史库与最新快照分开计算，未拼接价格，截止日可能较早。':'快照只含当前股票池，存在幸存者偏差。')+'独立区间收益不代表连续持仓收益。'));
}
async function inspect(action){
  if(loading)return;
  loading=true;
  const archive=action==='archive', params={date:data.date,asof:data.dates.at(-1),mix:data.mix};
  if(archive||action==='rolling'){
    popup('正在运行滚动验证',note(archive?'按批读取历史库并复核各段收益，可能需要几分钟。':'正在逐段验证当前、已保存和动态组合。')+'<progress></progress>',true);
  }
  try{
    const result=await api({...params,action:archive?'rolling':action,archive});
    if(action==='track'||action==='review'){ledger(result);if(action==='track')notice('跟踪组合已保存')}
    else if(action==='health')diagnostics(result);
    else if(modal.open)rollingReport(result,archive);
  }catch(err){modal.close();notice(err.message)}
  finally{loading=false}
}
function stockStudy(s){
  if(!s?.bins)return '';
  return '<details open><summary>形态与高开统计</summary>'+metrics({'近 20 日低点 / 支撑参考':fmt(s.support),
    '20 日高点 / 压力参考':fmt(s.pressure),'距高点':signed(s.retreat),'相似日次日上涨率':rate(s.win)})+
    note('动量、相对量和波动率分位平均相差不超过 10 分的历史样本 '+s.similar+' 次，次日收盘平均涨幅 '+pct(s.gain)+'。区间高低点仅作参考。')+
    table(header(['开盘相对前收','历史次数','日内上涨率','日内均值']),s.bins.map(b=>'<tr><td>'+b.name+'</td><td>'+b.count+'</td><td>'+rate(b.win)+'</td><td>'+signed(b.gain)+'</td></tr>').join(''))+
    note('按个股截至所选日的全部有效样本统计，未扣费。')+'</details>';
}
function miningTools(){
  const m=discovery?.date===data.date?discovery:null;
  return card(group('挖掘候选因子','<small>独立验证后入库</small>')+
    note('限定动量、相对量、突破、振幅、波动率和量价协同六类算子，窗口 3–60 日。筛除重复或低相关性信号，再逐段验证。')+
    '<div class="group">'+button('mineLocal','本地试验')+button('mineAI','AI 提出公式','soft')+'</div>'+
    (m?note(esc(m.text))+table(header(['候选','120 日 IC','通过段','平均超额','结果']),m.results.map(r=>
      '<tr><td>'+esc(r.name)+'</td><td>'+fmt(r.ic,3)+'</td><td>'+(r.count==null?'—':r.wins+'/'+r.count)+'</td><td>'+signed(r.excess)+'</td><td>'+esc(r.reason)+'</td></tr>').join('')):'')+
    note('只在最新行情挖掘。模型接收验证开始前的因子统计，公式不会执行外部代码。通过的公式进入因子库，不自动修改手动组合。'));
}
let discovery;
async function discover(useAI){
  if(researching)return;
  if(data.date!==data.dates.at(-1))return notice('请切换到最近收盘日再运行');
  const query={date:data.date,asof:data.date};
  researching=true;researchError='';discovery=null;render();
  try{
    let specs=[{op:'flow',n:12},{op:'breakout',n:35},{op:'volume',n:8}],text='本地候选 · 量价协同、突破和相对量';
    if(useAI){
      if(!provider.model||!provider.endpoint||!window.qtradeDesktop?.analyze)throw Error('请先在桌面工作台配置模型');
      const summary=await api({...query,action:'research'});
      const reply=await window.qtradeDesktop.analyze(provider,{...summary,task:'mine'});
      if(reply.error)throw Error(reply.error);
      specs=reply.specs;text=reply.analysis;
    }
    const result=await api({...query,action:'mine',specs});
    discovery={...result,date:query.date,text};
    if(result.results.some(x=>x.passed))await load(data.date,data.mix,page);
  }catch(e){researchError=e.message}
  finally{researching=false;if(page==='ai')render()}
}
async function describeStock(){
  const el=$('stockAnalysis');
  if(!el||!provider.model||!provider.endpoint||!window.qtradeDesktop?.analyze)return notice('先在 AI 工作台配置模型');
  el.disabled=true;el.textContent='分析中…';
  const reply=await window.qtradeDesktop.analyze(provider,{task:'stock',asof:data.date,...el.summary}).catch(()=>({error:'模型连接失败'}));
  el.textContent='重新分析';el.disabled=false;
  if($('stockAnalysis')===el)$('stockText').textContent=reply.error||reply.analysis;
}
