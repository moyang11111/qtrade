'use strict';

const prompt = '分析以下截至指定日的 A 股因子统计。rankIC20 是因子与次日开盘至再下一开盘收益的近20期平均排名相关系数，count 是覆盖股票数。只依据所给统计，提出3种互补的多因子组合。只返回 JSON 对象 {"analysis":"中文简析各组合依据和局限","mixes":[{"因子ID":35,"另一ID":-20}]}。每组用2至6个给定的英文ID，权重是绝对值1到100的非零整数，正数偏好高值，负数偏好低值。不估算收益，不编造数据。';

function buildRequest({ endpoint, model, key, protocol }, summary) {
  const url = new URL(endpoint);
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) throw Error('请填写 HTTPS 接口地址，本机可用 HTTP，地址中不要放密钥或查询参数');
  if (!model || model.length > 160 || !/^[\w.:/-]+$/.test(model)) throw Error('请检查模型名称');
  if (!key && !local) throw Error('请填写 API 密钥');
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const instructions = summary.task === 'mine'
    ? '依据输入的历史因子统计，提出最多3个待检验的新因子。只输出JSON {"analysis":"中文依据和局限","specs":[{"op":"flow","n":12}]}。op只允许momentum动量、volume相对量、breakout突破、range振幅、volatility波动率、flow量价协同，n为3到60的整数。不要给收益预测。'
    : summary.task === 'stock'
      ? '解释个股匿名统计，factors为0到100分位，bins为高开区间日内表现，similar为相似日个数。提示小样本、波动风险和局限，不给买卖指令，不预测未来。只输出JSON {"analysis":"中文解读"}。'
      : prompt;
  const content = instructions + '\n' + JSON.stringify(summary);
  const messages = [{role:'user',content}];
  let body = {model,messages};
  let suffix = '/chat/completions';
  if (protocol === 'responses') {
    suffix = '/responses';
    body = {model,input:content};
  } else if (protocol === 'messages') {
    suffix = '/messages';
    delete headers.Authorization;
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    body.max_tokens = 1800;
  } else if (protocol === 'gemini') {
    suffix = '/models/' + encodeURIComponent(model) + ':generateContent';
    delete headers.Authorization;
    headers['x-goog-api-key'] = key;
    body = {contents:[{parts:[{text:content}]}]};
  } else if (protocol !== 'chat') throw Error('请选择接口协议');
  url.pathname = url.pathname.replace(/\/+$/,'');
  if (!url.pathname.endsWith(suffix)) url.pathname = url.pathname.replace(/\/+$/,'') + suffix;
  return {url,headers,body};
}

function parseReply(json, factors, task) {
  const raw = json.choices?.[0]?.message?.content ??
    json.output?.flatMap(o => o.content || []).find(c => c.type === 'output_text')?.text ??
    json.content?.find(c => c.type === 'text')?.text ??
    json.candidates?.[0]?.content?.parts?.find(c => c.text && !c.thought)?.text;
  if (typeof raw !== 'string') throw Error();
  const {analysis,mixes,specs} = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi,''));
  if (typeof analysis !== 'string') throw Error();
  if (task === 'stock') return {analysis:analysis.slice(0,2000)};
  if (task === 'mine') {
    if (!Array.isArray(specs)||!specs.length||specs.length>3||specs.some(s=>
      !['momentum','volume','breakout','range','volatility','flow'].includes(s.op)||
      !Number.isInteger(s.n)||s.n<3||s.n>60||Object.keys(s).length!==2)) throw Error();
    return {analysis:analysis.slice(0,2000),specs};
  }
  if (!Array.isArray(mixes) || !mixes.length || mixes.length > 6) throw Error();
  for (const mix of mixes) {
    const entries = Object.entries(mix);
    if (entries.length < 2 || entries.length > 6 ||
        entries.some(([k,w]) => !Object.hasOwn(factors,k) || !Number.isInteger(w) || !w || Math.abs(w)>100)) throw Error();
  }
  return {analysis:analysis.slice(0,2000),mixes};
}

async function analyze(config, summary, request=fetch) {
  let args;
  try { args = buildRequest(config,summary); }
  catch (error) { return {error:error instanceof TypeError ? '接口地址格式不正确' : error.message}; }
  try {
    const response = await request(args.url, {method:'POST',headers:args.headers,body:JSON.stringify(args.body),
      signal:AbortSignal.timeout(90000),redirect:'error',credentials:'omit'});
    if (!response.ok) return {error:'接口返回 HTTP ' + response.status + '，请核对地址、模型、密钥和额度'};
    const chunks=[];
    let size=0;
    for await (const chunk of response.body) {
      if ((size+=chunk.length)>512*1024) return {error:'模型回复过长'};
      chunks.push(chunk);
    }
    try { return parseReply(JSON.parse(Buffer.concat(chunks).toString()),summary.factors,summary.task); }
    catch { return {error:'模型回复格式不符合要求，请重试或切换模型'}; }
  } catch { return {error:'无法连接模型或请求超时，请检查接口与网络'}; }
}

module.exports = {analyze,buildRequest,parseReply};
