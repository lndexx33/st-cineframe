'use strict';

/**
 * 零依赖大模型 JSON 提取与容错修复器
 */

function stripThinkBlocks(text) {
  let out = String(text == null ? '' : text);
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  out = out.replace(/<Tag_think>[\s\S]*?<\/Tag_think>/gi, '');
  // 若只出现了未闭合的开头 <think> 或孤立闭合 </think>
  const closeIdx = out.search(/<\/(?:think|Tag_think)>/i);
  if (closeIdx !== -1 && !/<(?:think|Tag_think)>/i.test(out.slice(0, closeIdx))) {
    out = out.slice(closeIdx).replace(/^<\/(?:think|Tag_think)>/i, '');
  }
  return out.trim();
}

function stripCodeFences(text) {
  const s = String(text || '').trim();
  const closedMatch = s.match(/```(?:json|jsonc|javascript|js)?\s*\r?\n?([\s\S]*?)```/i);
  if (closedMatch && closedMatch[1] && closedMatch[1].trim()) {
    return closedMatch[1].trim();
  }
  const openMatch = s.match(/```(?:json|jsonc)?\s*\r?\n?([\s\S]*)$/i);
  if (openMatch && openMatch[1] && openMatch[1].trim() && s.startsWith('```')) {
    return openMatch[1].trim();
  }
  return s;
}

/**
 * 利用状态机扫描提取首个完整 `{...}` 或 `[...]`，正确处理字符串与转义。
 * 若发生截断未闭合，保留起始点到末尾并自动补全缺失括号。
 */
function extractFirstJsonBlockWithMeta(text) {
  const s = String(text || '');
  const objIdx = s.indexOf('{');
  const arrIdx = s.indexOf('[');
  let start = -1;
  if (objIdx !== -1 && (arrIdx === -1 || objIdx < arrIdx)) start = objIdx;
  else if (arrIdx !== -1) start = arrIdx;
  if (start === -1) return { block: '', truncated: false, unclosedDepth: 0, endedInString: false };

  const stack = [];
  let inString = false;
  let quoteChar = '"';
  let escaped = false;

  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '“' || ch === '”' || ch === '‘' || ch === '’') {
      inString = true;
      quoteChar = ch === '“' ? '”' : (ch === '‘' ? '’' : ch);
      continue;
    }

    if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) {
          return {
            block: s.slice(start, i + 1),
            truncated: false,
            unclosedDepth: 0,
            endedInString: false,
          };
        }
      }
    }
  }

  // 若末尾被截断，返回从 start 到末尾并标记截断元数据（后续修复阶段补闭合括号）
  return {
    block: s.slice(start),
    truncated: inString || stack.length > 0,
    unclosedDepth: stack.length,
    endedInString: inString,
  };
}

function extractFirstJsonBlock(text) {
  return extractFirstJsonBlockWithMeta(text).block;
}

/**
 * 词法级修复：
 * - 修复中文弯引号“”作为 JSON 结构引号
 * - 修复单引号包裹键名/字符串
 * - 修复字符串内未转义换行符/制表符与控制字符
 * - 清除对象或数组尾随逗号 ,} / ,]
 * - 修复未加引号的对象键名
 * - 补全缺失闭合括号
 */
function repairJsonTextWithMeta(rawBlock) {
  const s = String(rawBlock || '').trim();
  if (!s) return { text: '', truncated: false, endedInString: false, unclosedDepth: 0 };

  let out = '';
  const stack = [];
  let inString = false;
  let strDelimiter = '"';
  let escaped = false;

  // 第一遍：规整引号、字符串内控制字符与换行、注释
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];

    if (inString) {
      if (escaped) {
        // 检查合法转义字符
        if ('"\\/bfnrtu'.includes(ch)) {
          out += ch;
        } else if (ch === "'" || ch === '“' || ch === '”') {
          out += ch;
        } else {
          // 非法反斜杠，保留字面反斜杠（如 Windows 路径或正则）
          out += '\\' + ch;
        }
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += '\\';
        escaped = true;
        continue;
      }
      if (
        (strDelimiter === '"' && ch === '"') ||
        (strDelimiter === "'" && ch === "'") ||
        (strDelimiter === '“' && (ch === '”' || ch === '“')) ||
        (strDelimiter === '‘' && (ch === '’' || ch === '‘'))
      ) {
        out += '"';
        inString = false;
        continue;
      }
      // 字符串内部如果出现双引号（当原始分隔符为单引号或弯引号时）需要转义
      if (ch === '"') {
        out += '\\"';
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += ' ';
        continue;
      }
      out += ch;
      continue;
    }

    // 跳过 // 单行注释与 /* */ 块注释
    if (ch === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const endComment = s.indexOf('*/', i + 2);
      if (endComment === -1) break;
      i = endComment + 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') {
      inString = true;
      strDelimiter = ch;
      out += '"';
      continue;
    }

    // 若意外遇到孤立右弯引号，尝试按结构双引号处理
    if (ch === '”' || ch === '’') {
      out += '"';
      continue;
    }

    // 结构位全角标点规整
    if (ch === '：') {
      out += ':';
      continue;
    }
    if (ch === '，') {
      out += ',';
      continue;
    }

    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }

    out += ch;
  }

  const endedInString = inString;
  const unclosedDepth = stack.length;
  const truncated = endedInString || unclosedDepth > 0;

  if (inString) {
    if (escaped) out += '\\';
    out += '"';
  }

  // 移除字符串外部的尾随逗号（通过安全扫描，绝不误伤字符串内 `",}"`）
  out = removeTrailingCommasOutsideStrings(out);
  out = quoteUnquotedKeysOutsideStrings(out);
  out = normalizeChineseBooleansOutsideStrings(out);
  out = removeTrailingCommasOutsideStrings(out);

  // 补全未闭合括号
  while (stack.length > 0) {
    const closer = stack.pop();
    out = removeTrailingCommasOutsideStrings(out).replace(/,\s*$/, '');
    out += closer;
  }

  return { text: out, truncated, endedInString, unclosedDepth };
}

function repairJsonText(rawBlock) {
  return repairJsonTextWithMeta(rawBlock).text;
}

function removeTrailingCommasOutsideStrings(str) {
  let res = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      res += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      res += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < str.length && /\s/.test(str[j])) j += 1;
      if (j < str.length && (str[j] === '}' || str[j] === ']')) {
        continue;
      }
    }
    res += ch;
  }
  return res;
}

function quoteUnquotedKeysOutsideStrings(str) {
  // 匹配结构位置 { 或 , 后面的裸标识符键名: id:
  let res = '';
  let inStr = false;
  let esc = false;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (inStr) {
      res += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      res += ch;
      i += 1;
      continue;
    }
    if (ch === '{' || ch === ',') {
      res += ch;
      i += 1;
      let ws = '';
      while (i < str.length && /\s/.test(str[i])) {
        ws += str[i];
        i += 1;
      }
      res += ws;
      if (i < str.length && /[a-zA-Z_$]/.test(str[i])) {
        let j = i;
        while (j < str.length && /[a-zA-Z0-9_$-]/.test(str[j])) j += 1;
        let k = j;
        while (k < str.length && /\s/.test(str[k])) k += 1;
        if (k < str.length && str[k] === ':') {
          const keyName = str.slice(i, j);
          res += '"' + keyName + '"';
          i = j;
          continue;
        }
      }
      continue;
    }
    res += ch;
    i += 1;
  }
  return res;
}

function normalizeChineseBooleansOutsideStrings(str) {
  let res = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      res += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      res += ch;
      continue;
    }
    if (str.startsWith('True', i)) {
      res += 'true';
      i += 3;
      continue;
    }
    if (str.startsWith('False', i)) {
      res += 'false';
      i += 4;
      continue;
    }
    if (str.startsWith('None', i)) {
      res += 'null';
      i += 3;
      continue;
    }
    res += ch;
  }
  return res;
}

/**
 * 解析 LLM 宽松 JSON 输出并附带截断元数据（P2-C11）
 * @param {string|object} rawText
 * @returns {{ data: any, truncated: boolean, endedInString: boolean, unclosedDepth: number }}
 */
function healJsonWithMeta(rawText) {
  if (rawText !== null && typeof rawText === 'object') {
    return { data: rawText, truncated: false, endedInString: false, unclosedDepth: 0 };
  }
  const strippedThink = stripThinkBlocks(rawText);
  if (!strippedThink) {
    throw new Error('模型响应为空，无法解析 JSON');
  }

  const unfenced = stripCodeFences(strippedThink);
  const candidates = [];

  const extractedMeta = extractFirstJsonBlockWithMeta(unfenced);
  if (extractedMeta.block) {
    candidates.push({ text: extractedMeta.block, meta: extractedMeta });
  }
  if (unfenced && unfenced !== extractedMeta.block) {
    candidates.push({ text: unfenced, meta: extractFirstJsonBlockWithMeta(unfenced) });
  }
  const rawMeta = extractFirstJsonBlockWithMeta(strippedThink);
  if (rawMeta.block && !candidates.some((c) => c.text === rawMeta.block)) {
    candidates.push({ text: rawMeta.block, meta: rawMeta });
  }

  for (const cand of candidates) {
    try {
      const data = JSON.parse(cand.text);
      return {
        data,
        truncated: false,
        endedInString: false,
        unclosedDepth: 0,
      };
    } catch {
      // ignore and try repair
    }
    try {
      const repaired = repairJsonTextWithMeta(cand.text);
      if (repaired.text) {
        const data = JSON.parse(repaired.text);
        return {
          data,
          truncated: Boolean(repaired.truncated || cand.meta?.truncated),
          endedInString: Boolean(repaired.endedInString || cand.meta?.endedInString),
          unclosedDepth: Math.max(repaired.unclosedDepth || 0, cand.meta?.unclosedDepth || 0),
        };
      }
    } catch {
      // continue to next candidate
    }
  }

  const snippet = strippedThink.slice(0, 180).replace(/\s+/g, ' ');
  throw new Error(`JSON 解析失败，原始片段: ${snippet}`);
}

/**
 * 解析 LLM 宽松 JSON 输出
 * @param {string|object} rawText
 * @returns {any}
 */
function parseLooseJson(rawText) {
  return healJsonWithMeta(rawText).data;
}

module.exports = {
  stripThinkBlocks,
  stripCodeFences,
  extractFirstJsonBlock,
  repairJsonText,
  healJsonWithMeta,
  parseLooseJson,
};
