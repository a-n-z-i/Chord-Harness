/**
 * 模型输入能力判定。
 * 图片不是盲目塞给所有模型：只有供应商显式标注或模型 ID 命中已知视觉/多模态家族时才发送 image_url；
 * 同时引擎在模型返回 400/422 时会自动去掉图片重试一次（运行时兜底）。
 */

const VISION_RE = /(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o|o1(?:-|$)|o3(?:-|$)|o4(?:-|$)|claude-3|claude-4|claude-(?:sonnet|opus|haiku)|gemini|qwen[\w.-]*vl|qwen2(?:\.5)?-vl|qwen3-vl|qvq|llava|bakllava|pixtral|internvl|minicpm-v|glm-4(?:\.\d+)?v|glm-4\.5v|kimi[\w.-]*vl|moonshot[\w.-]*vision|yi-vl|cogvlm|deepseek-vl|janus|phi-3\.5-vision|phi-4-multimodal|llama-3\.2[\w.-]*vision|llama-4[\w.-]*vision|mistral[\w.-]*vision|grok[\w.-]*vision|(^|[-_/])vl(?:[-_/]|$)|vision|multimodal|omni)/i;

export function normalizeVisionMode(v) {
  return v === 'on' || v === 'off' ? v : 'auto';
}

/** @returns {{supported:boolean, mode:'auto'|'on'|'off', reason:string}} */
export function visionCapability(provider) {
  const mode = normalizeVisionMode(provider?.vision);
  const model = String(provider?.model || '').trim();
  if (!provider) return { supported: false, mode, reason: '未配置模型' };
  if (mode === 'off') return { supported: false, mode, reason: '供应商配置已关闭图片输入' };
  if (mode === 'on') return { supported: true, mode, reason: '供应商配置已开启图片输入' };
  const hit = VISION_RE.test(model);
  return { supported: hit, mode, reason: hit ? `模型 ID「${model}」属于已知视觉/多模态家族` : `模型 ID「${model}」未识别为视觉模型，图片仅保留元数据` };
}

export function modelSupportsVision(provider) {
  return visionCapability(provider).supported;
}
