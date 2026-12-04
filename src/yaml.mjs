// Zero-dependency YAML subset + JSON parser so forksync runs directly on Node 22 without npm install.

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (ch === '"' && raw[i - 1] === "\\") {
        // Count preceding backslashes to distinguish escaped quote from closing quote.
        let bs = 0;
        for (let j = i - 1; j >= 0 && raw[j] === "\\"; j -= 1) bs += 1;
        if (bs % 2 === 1) continue;
      }
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && text[i + 1] === "'") {
        current += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) bs += 1;
      if (bs % 2 === 0) inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth -= 1;
      else if (ch === delimiter && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.length > 0 || parts.length > 0) {
    parts.push(current);
  }
  return parts;
}

function findMappingColon(text) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) bs += 1;
      if (bs % 2 === 0) inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth -= 1;
      else if (ch === ":" && depth === 0) {
        const next = text[i + 1];
        if (next === undefined || next === " " || next === "\t") {
          return i;
        }
      }
    }
  }
  return -1;
}

function unquoteDouble(str) {
  let out = "";
  for (let i = 1; i < str.length - 1; i += 1) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length - 1) {
      const next = str[i + 1];
      i += 1;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        default:
          out += `\\${next}`;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseScalar(raw, lineNo) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "[]") return [];
  if (trimmed === "{}") return {};

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unquoteDouble(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseScalar(item, lineNo));
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitTopLevel(inner, ",")) {
      const idx = findMappingColon(pair);
      if (idx === -1) {
        throw new Error(`YAML syntax error on line ${lineNo}: invalid inline mapping "${pair}"`);
      }
      const key = String(parseScalar(pair.slice(0, idx), lineNo));
      obj[key] = parseScalar(pair.slice(idx + 1), lineNo);
    }
    return obj;
  }

  if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(trimmed)) {
    return Number.parseFloat(trimmed);
  }

  return trimmed;
}

function parseBlockScalar(lines, startIndex, parentIndent, indicator) {
  const folded = indicator.startsWith(">");
  const chomp = indicator.endsWith("-") ? "strip" : indicator.endsWith("+") ? "keep" : "clip";
  const collected = [];
  let blockIndent = null;
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      collected.push("");
      i += 1;
      continue;
    }
    const indent = line.match(/^ */)[0].length;
    if (indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = indent;
    collected.push(line.slice(Math.min(blockIndent, indent)));
    i += 1;
  }

  let trailingEmpty = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingEmpty += 1;
  }

  let text;
  if (!folded) {
    text = collected.join("\n");
  } else {
    const out = [];
    for (let idx = 0; idx < collected.length; idx += 1) {
      const cur = collected[idx];
      if (cur === "") {
        out.push("\n");
      } else if (idx > 0 && collected[idx - 1] !== "" && !cur.startsWith(" ")) {
        out.push(` ${cur}`);
      } else if (idx > 0 && collected[idx - 1] !== "") {
        out.push(`\n${cur}`);
      } else {
        out.push(cur);
      }
    }
    text = out.join("");
  }

  if (chomp === "keep") {
    text += "\n".repeat(trailingEmpty + (collected.length > 0 ? 1 : 0));
  } else if (chomp === "clip" && collected.length > 0) {
    text += "\n";
  }

  return { value: text, nextIndex: i };
}

function nextMeaningfulIndex(lines, startIndex) {
  let i = startIndex;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) return i;
    i += 1;
  }
  return lines.length;
}

function parseBlock(lines, startIndex, expectedIndent) {
  const firstIdx = nextMeaningfulIndex(lines, startIndex);
  if (firstIdx >= lines.length) return { value: null, nextIndex: lines.length };

  const firstLine = lines[firstIdx];
  const indent = firstLine.match(/^ */)[0].length;
  if (indent < expectedIndent) {
    return { value: null, nextIndex: firstIdx };
  }

  const content = stripInlineComment(firstLine.slice(indent));
  if (content === "-" || content.startsWith("- ")) {
    return parseSequence(lines, firstIdx, indent);
  }
  if (findMappingColon(content) !== -1) {
    return parseMapping(lines, firstIdx, indent);
  }
  return { value: parseScalar(content, firstIdx + 1), nextIndex: firstIdx + 1 };
}

function parseSequence(lines, startIndex, seqIndent) {
  const arr = [];
  let i = startIndex;

  while (i < lines.length) {
    i = nextMeaningfulIndex(lines, i);
    if (i >= lines.length) break;

    const line = lines[i];
    const indent = line.match(/^ */)[0].length;
    if (indent < seqIndent) break;
    if (indent > seqIndent) {
      throw new Error(`YAML syntax error on line ${i + 1}: unexpected indentation in sequence`);
    }

    const rawAfterIndent = line.slice(indent);
    if (!(rawAfterIndent === "-" || rawAfterIndent.startsWith("- "))) {
      break;
    }

    const rest = stripInlineComment(rawAfterIndent.slice(1).trimStart());
    if (rest === "") {
      const nextIdx = nextMeaningfulIndex(lines, i + 1);
      if (nextIdx >= lines.length || lines[nextIdx].match(/^ */)[0].length <= seqIndent) {
        arr.push(null);
        i += 1;
      } else {
        const child = parseBlock(lines, nextIdx, seqIndent + 1);
        arr.push(child.value);
        i = child.nextIndex;
      }
      continue;
    }

    if (/^[|>][+-]?$/.test(rest)) {
      const block = parseBlockScalar(lines, i + 1, seqIndent, rest);
      arr.push(block.value);
      i = block.nextIndex;
      continue;
    }

    const colonIdx = findMappingColon(rest);
    if (colonIdx !== -1) {
      const itemIndent = seqIndent + 2;
      const obj = {};
      const key = String(parseScalar(rest.slice(0, colonIdx), i + 1));
      const valRaw = rest.slice(colonIdx + 1).trim();

      if (valRaw === "") {
        const nextIdx = nextMeaningfulIndex(lines, i + 1);
        if (nextIdx < lines.length && lines[nextIdx].match(/^ */)[0].length > itemIndent) {
          const child = parseBlock(lines, nextIdx, itemIndent + 1);
          obj[key] = child.value;
          i = child.nextIndex;
        } else {
          obj[key] = null;
          i += 1;
        }
      } else if (/^[|>][+-]?$/.test(valRaw)) {
        const block = parseBlockScalar(lines, i + 1, itemIndent, valRaw);
        obj[key] = block.value;
        i = block.nextIndex;
      } else {
        obj[key] = parseScalar(valRaw, i + 1);
        i += 1;
      }

      const contIdx = nextMeaningfulIndex(lines, i);
      if (contIdx < lines.length) {
        const contIndent = lines[contIdx].match(/^ */)[0].length;
        if (contIndent === itemIndent) {
          const restMap = parseMapping(lines, contIdx, itemIndent);
          Object.assign(obj, restMap.value);
          i = restMap.nextIndex;
        }
      }
      arr.push(obj);
      continue;
    }

    arr.push(parseScalar(rest, i + 1));
    i += 1;
  }

  return { value: arr, nextIndex: i };
}

function parseMapping(lines, startIndex, mapIndent) {
  const obj = {};
  let i = startIndex;

  while (i < lines.length) {
    i = nextMeaningfulIndex(lines, i);
    if (i >= lines.length) break;

    const line = lines[i];
    const indent = line.match(/^ */)[0].length;
    if (indent < mapIndent) break;
    if (indent > mapIndent) {
      throw new Error(`YAML syntax error on line ${i + 1}: unexpected indentation in mapping`);
    }

    const content = stripInlineComment(line.slice(indent));
    if (content === "-" || content.startsWith("- ")) break;

    const colonIdx = findMappingColon(content);
    if (colonIdx === -1) {
      throw new Error(`YAML syntax error on line ${i + 1}: expected "key: value", got "${content}"`);
    }

    const key = String(parseScalar(content.slice(0, colonIdx), i + 1));
    const valRaw = content.slice(colonIdx + 1).trim();

    if (valRaw === "") {
      const nextIdx = nextMeaningfulIndex(lines, i + 1);
      if (nextIdx >= lines.length) {
        obj[key] = null;
        i = nextIdx;
        continue;
      }
      const nextIndent = lines[nextIdx].match(/^ */)[0].length;
      const nextContent = lines[nextIdx].slice(nextIndent);
      // Allow YAML zero-indented sequences under a mapping key (e.g. `items:\n- a`).
      const isSameIndentSeq =
        nextIndent === mapIndent && (nextContent === "-" || nextContent.startsWith("- "));
      if (nextIndent > mapIndent || isSameIndentSeq) {
        const child = parseBlock(lines, nextIdx, nextIndent);
        obj[key] = child.value;
        i = child.nextIndex;
      } else {
        obj[key] = null;
        i += 1;
      }
      continue;
    }

    if (/^[|>][+-]?$/.test(valRaw)) {
      const block = parseBlockScalar(lines, i + 1, mapIndent, valRaw);
      obj[key] = block.value;
      i = block.nextIndex;
      continue;
    }

    obj[key] = parseScalar(valRaw, i + 1);
    i += 1;
  }

  return { value: obj, nextIndex: i };
}

export function parseYaml(source) {
  const cleaned = String(source ?? "")
    .replace(/^﻿/, "")
    .replaceAll("\r\n", "\n");
  const trimmed = cleaned.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const lines = cleaned.split("\n");
  const { value } = parseBlock(lines, 0, 0);
  return value ?? {};
}

function formatScalarYaml(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (
    str === "" ||
    str === "true" ||
    str === "false" ||
    str === "null" ||
    str === "~" ||
    /^[-?:,\[\]{}#&*!|>'"%@`]/.test(str) ||
    /[:#]\s|\s#/.test(str) ||
    str.endsWith(":") ||
    str.includes('"') ||
    str.includes("'") ||
    str.includes("\\") ||
    /^-?\d+(?:\.\d+)?$/.test(str) ||
    str.trim() !== str
  ) {
    return JSON.stringify(str);
  }
  return str;
}

export function stringifyYaml(value, indent = 0) {
  const pad = " ".repeat(indent);
  if (value === null || value === undefined || typeof value !== "object") {
    return formatScalarYaml(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item).filter(([, v]) => v !== undefined);
          if (entries.length === 0) return `${pad}- {}`;
          const [firstKey, firstVal] = entries[0];
          const firstLine = formatKeyValue(firstKey, firstVal, indent + 2);
          const restLines = entries
            .slice(1)
            .map(([k, v]) => `${" ".repeat(indent + 2)}${formatKeyValue(k, v, indent + 2)}`);
          return [`${pad}- ${firstLine}`, ...restLines].join("\n");
        }
        if (typeof item === "string" && item.includes("\n")) {
          const body = item
            .replace(/\n$/, "")
            .split("\n")
            .map((line) => `${" ".repeat(indent + 2)}${line}`)
            .join("\n");
          return `${pad}- |\n${body}`;
        }
        return `${pad}- ${formatScalarYaml(item)}`;
      })
      .join("\n");
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return "{}";
  return entries.map(([k, v]) => `${pad}${formatKeyValue(k, v, indent)}`).join("\n");
}

function formatKeyValue(key, val, indent) {
  const safeKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
  if (typeof val === "string" && val.includes("\n")) {
    const body = val
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => `${" ".repeat(indent + 2)}${line}`)
      .join("\n");
    return `${safeKey}: |\n${body}`;
  }
  if (val !== null && typeof val === "object") {
    if (Array.isArray(val) && val.length === 0) return `${safeKey}: []`;
    if (!Array.isArray(val) && Object.keys(val).length === 0) return `${safeKey}: {}`;
    return `${safeKey}:\n${stringifyYaml(val, indent + 2)}`;
  }
  return `${safeKey}: ${formatScalarYaml(val)}`;
}
