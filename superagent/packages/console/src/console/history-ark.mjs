// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { maskText } from './history-text.mjs';
import { validEp, validKey } from '../../console/quality-ark.js';

export const arkEndpoint = 'https://ark.cn-beijing.volces.com/api/v3/responses';

function fail(hint,problem='format',tokens=0) {
  throw Object.assign(new Error('invalid_assessment'),{hint,problem,tokens});
}
export { fail as invalidAssessment };
export function checkText(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max*2) {
    fail(field && field+' 必须是非空字符串，用不超过 '+max+' 字简述。','text');
  }
  return maskText(value,max);
}
// No provider calls during preview or on page load.
export function arkJudge({key,ep,fetchImpl = fetch,signal,responseFormat,temperature}) {
  if (!validEp(ep) || !validKey(key)) throw new Error('invalid_configuration');
  return async (instructions, payload) => {
    const timeout = AbortSignal.timeout(45_000);
    const format=responseFormat?.(payload);
    const response = await fetchImpl(arkEndpoint,{
      method:'POST',redirect:'error',signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
      body:JSON.stringify({model:ep,store:false,thinking:{type:'disabled'},max_output_tokens:4096,
        text:format ? {format} : undefined,temperature,
        input:[{role:'system',content:instructions},{role:'user',content:JSON.stringify(payload)}]}),
    });
    // Older endpoints may reject structured output. Reuse inferStep's one
    // counted retry, for this task only. Never retry arbitrary 4xx errors.
    if ((format || temperature!==undefined) && response.status===400) {
      const error=(await response.json().catch(()=>null))?.error;
      const detail=[error?.param,error?.message].join(' ');
      if (temperature!==undefined && /\btemperature\b/i.test(detail)) {
        temperature=undefined;
        fail('请按原要求重新生成。','format');
      }
      if (format && /text[.\s]+format|json_schema|structured output/i.test(detail)) {
        responseFormat=undefined;
        fail('本次请直接按提示中的 JSON 结构输出。','format');
      }
    }
    if (!response.ok) throw new Error('http_'+response.status);
    const body = await response.json().catch(err=>{
      if (err instanceof SyntaxError) fail('请只返回完整 JSON。','json');
      throw err;
    });
    const total = body?.usage?.total_tokens;
    const tokens = Number.isSafeInteger(total) && total>0 ? total : 0;
    if (body?.status !== 'completed') fail('上次未完整返回。缩短每条描述，保留必填字段并闭合 JSON。','incomplete',tokens);
    const content = Array.isArray(body.output) && body.output.find(m => m?.type === 'message')?.content;
    const answer = Array.isArray(content) && content.find(c => c?.type === 'output_text')?.text;
    let raw;
    try { raw = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')); }
    catch { fail('上次无法解析。只返回合法 JSON，使用双引号，字符串内换行和引号须转义。','json',tokens); }
    return {raw,tokens};
  };
}

export async function inferStep(infer, prompt, input, validate) {
  let tokens = 0, calls = 0;
  for (let attempt = 0; ; attempt++) {
    calls++;
    try {
      const result = await infer(prompt,input);
      tokens += result.tokens;
      return {value:validate(result.raw),tokens,calls};
    } catch (err) {
      if (attempt || !/^(invalid_assessment|http_429|http_5\d\d)$/.test(err.message)) throw err;
      if (err.message.startsWith('http_')) await new Promise(resolve => setTimeout(resolve,1500));
      else {
        tokens += err.tokens ?? 0;
        prompt += '\n请修正上次输出。'+(err.hint || '遵守上述字段、枚举和引用范围。')+'只输出修正后的完整 JSON 对象。';
      }
    }
  }
}
