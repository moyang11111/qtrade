'use strict';

const provider = {protocol:'chat',endpoint:'',model:'',key:''};
let comparison, analysis='', researchError='', researching=false;

function workbench(){
  const choices = {chat:'OpenAI 兼容 · Chat Completions',responses:'OpenAI · Responses',
    messages:'Anthropic · Messages',gemini:'Gemini · generateContent'};
  const config = card(group('模型接入',button('forget','清空','link'))+`
    <div class="stack config">
      <label class="field">协议<select data-config="protocol">${Object.entries(choices).map(([k,v])=>`<option value="${k}" ${provider.protocol===k?'selected':''}>${v}</option>`).join('')}</select></label>
      <label class="field">接口地址（含版本路径）<input data-config="endpoint" type="url" autocomplete="off" placeholder="https://…/v1" value="${esc(provider.endpoint)}"></label>
      <label class="field">模型 ID<input data-config="model" autocomplete="off" placeholder="填写服务商的模型名称" value="${esc(provider.model)}"></label>
      <label class="field">API 密钥<input id="aiKey" data-config="key" type="password" autocomplete="off" placeholder="仅本次会话使用，本机可留空"></label>
      <div class="note">主动调用模型时发送因子统计或个股页说明的匿名摘要。请确认服务地址可信，外部模型可能收费。</div>
      ${button('analyze',icon('ai')+' AI 分析并比较组合','primary wide')}
    </div>`);
  const method = card(group('研究方法','<span class="pill">TOP 10</span>')+`
    <div class="note spread">按所选日倒推 60 个交易日，在起点提取因子。前 40 个交易日按扣费后超额收益选出组合，同分时优先回撤小的方案。后 20 个交易日单独验证入选组合，不参与排名。</div>
    <div class="note">初始资金 10 万元，单边费用 5 基点，基准为股票池等权收益。前复权及当前股票池存在偏差，重复试验会增加过拟合风险。</div>`);
  const toolbar=card(group('因子研究',button('localResearch','仅本地比较','soft'))+`
    <p class="note">行情截至 ${data.date} · ${money(data.market.length)} 只股票 · ${keys(data.factors).length} 个因子</p>
    <p role="status" class="researchStatus">${researching?'正在分析因子并回测候选组合…':esc(researchError)}</p>`);
  const result=comparison?.end===data.date?comparisonView():card(`<div class="empty">
    <h2>比较多因子组合</h2><p class="spread">用本地规则生成候选，或接入 AI 增加候选方案。<br>所有收益和回撤均由 QTrade 本地回测计算。</p>
    ${button('localResearch',icon('test')+' 本地生成并回测','primary')}</div>`);
  return `<div class="grid lab"><div class="stack">${toolbar}${result}${miningTools()}${method}</div><div class="stack">${config}</div></div>`;
}

function comparisonView(){
  const {start,split,end,results,validation:v,summary}=comparison;
  const win=results[0];
  const verdict=v.excess>0?(v.gain>0?'验证期盈利并跑赢基准':'跑赢基准，未盈利'):'验证期未跑赢基准';
  const label=mix=>Object.entries(mix).map(([k,w])=>esc(data.factors[k][0])+(w>0?' ↑':' ↓')+
    fmt(Math.abs(w)*100/sum(mix),1)+'%').join('　');
  return card(group(esc(win.name)+' · 选优期第一',`<span class="pill">${verdict}</span>`)+
    `<p class="spread">${label(win.mix)}</p><small>独立验证　${split} 至 ${end}　·　已平仓 ${v.trades} 笔</small>`+
    metrics({'验证收益':signed(v.gain),'等权基准':signed(v.benchmark),'超额收益':signed(v.excess),'最大回撤':signed(v.drawdown)})+
    `<div class="group">${button('useWinner','查看每日前十','primary')}${button('editWinner','编辑与保存')}${button('replayWinner','查看验证回测')}</div>`)+
    `<section class="glass table">${group('候选组合',`<small>选优期　${start} 至 ${split}</small>`)}
    ${table(header(['方案','收益','超额收益','最大回撤','成交','']),results.map((r,i)=>`<tr><td>${esc(r.name)}</td><td>${signed(r.gain)}</td><td>${signed(r.excess)}</td><td>${signed(r.drawdown)}</td><td>${r.trades}</td><td><button class="link" data-act="chooseMix" data-index="${i}">查看权重</button></td></tr>`).join(''))}</section>`+
    (analysis?card(group('AI 分析','<small>模型观点</small>')+`<p class="note aiText">${esc(analysis)}</p>`):'')+
    card(`<details><summary>研究起点的因子统计　${summary.asof}</summary>${table(header(['因子','覆盖股票','20 日 Rank IC']),Object.values(summary.factors).map(f=>`<tr><td>${esc(f.name)}</td><td>${f.count}</td><td>${fmt(f.rankIC20,4)}</td></tr>`).join(''))}</details>`);
}

async function research(useAI){
  if(researching)return;
  const query={action:'research',date:data.date,asof:data.dates.at(-1)};
  researching=true;researchError='';comparison=null;analysis='';render();
  try{
    let proposals=[];
    if(useAI){
      if(!window.qtradeDesktop?.analyze)throw Error('请从桌面快捷方式打开工作台');
      if(!provider.endpoint.trim()||!provider.model.trim())throw Error('请填写接口地址和模型 ID');
      const config=Object.fromEntries(Object.entries(provider).map(([k,v])=>[k,v.trim()]));
      const summary=await api(query);
      const reply=await window.qtradeDesktop.analyze(config,summary);
      if(reply.error)throw Error(reply.error);
      proposals=reply.mixes;analysis=reply.analysis;
    }
    const result=await api({...query,proposals});
    if(data.date!==query.date||data.dates.at(-1)!==query.asof)throw Error('行情日期已变更，请重新比较');
    comparison=result;
  }catch(err){researchError=err.message}
  finally{researching=false;if(page==='ai')render()}
}
