/**
 * Plain text out of RTF. A single pass over the control words: paragraph and
 * line marks become newlines, `\'hh` bytes decode as Windows-1252, `\uN`
 * becomes the code point (skipping its ANSI fallback), and destination groups
 * that hold no body text (font and colour tables, document info, pictures,
 * headers, field instructions, anything marked `\*`) are skipped whole.
 */
import { ExtractFailure, StopWalk, type TextBudget } from "./budget.ts";

const SKIP_DESTINATIONS = new Set([
  "fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "headerl", "headerr", "headerf",
  "footer", "footerl", "footerr", "footerf", "fldinst", "xmlnstbl", "listtable", "listoverridetable",
  "rsidtbl", "generator", "themedata", "colorschememapping", "datastore", "latentstyles", "pgdsctbl",
  "filetbl", "revtbl", "bkmkstart", "bkmkend", "footnote", "annotation", "nonshppict", "shpinst",
]);

const BREAKS: Readonly<Record<string, string>> = {
  par: "\n", line: "\n", sect: "\n", page: "\n", row: "\n", tab: "\t", cell: "\t",
  emdash: "\u2014", endash: "\u2013", bullet: "\u2022", lquote: "\u2018", rquote: "\u2019",
  ldblquote: "\u201C", rdblquote: "\u201D", emspace: " ", enspace: " ",
};

const MAX_DEPTH = 1024;
const TIME_CHECK_EVERY = 65_536;

interface GroupState {
  skip: boolean;
  uc: number;
}

function isLetter(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

export function extractRtf(bytes: Uint8Array, budget: TextBudget): number {
  const src = new TextDecoder("latin1").decode(bytes);
  const cp1252 = new TextDecoder("windows-1252");
  const stack: GroupState[] = [];
  let state: GroupState = { skip: false, uc: 1 };
  let pendingSkip = 0;
  let groupStart = false;
  const out = (s: string) => {
    if (state.skip) return;
    if (pendingSkip > 0) {
      pendingSkip--;
      return;
    }
    budget.push(s);
    if (budget.full) throw new StopWalk();
  };

  try {
    let i = 0;
    let steps = 0;
    while (i < src.length) {
      if (++steps % TIME_CHECK_EVERY === 0) budget.checkTime();
      const ch = src[i]!;
      if (ch === "{") {
        if (stack.length >= MAX_DEPTH) throw new ExtractFailure("corrupt", "the RTF groups nest too deep");
        stack.push(state);
        state = { ...state };
        groupStart = true;
        i++;
        continue;
      }
      if (ch === "}") {
        state = stack.pop() ?? state;
        // A \u fallback never reaches past its group's end.
        pendingSkip = 0;
        groupStart = false;
        i++;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        i++;
        continue;
      }
      if (ch !== "\\") {
        groupStart = false;
        out(ch);
        i++;
        continue;
      }

      const next = src.charCodeAt(i + 1);
      if (Number.isNaN(next)) break;
      if (!isLetter(next)) {
        const sym = src[i + 1]!;
        i += 2;
        if (sym === "*") {
          if (groupStart) state.skip = true;
        } else if (sym === "'") {
          const byte = Number.parseInt(src.slice(i, i + 2), 16);
          i += 2;
          if (Number.isFinite(byte)) out(cp1252.decode(new Uint8Array([byte])));
        } else if (sym === "~") {
          out("\u00A0");
        } else if (sym === "_") {
          out("-");
        } else if (sym === "{" || sym === "}" || sym === "\\") {
          out(sym);
        } else if (sym === "\n" || sym === "\r") {
          out("\n");
        }
        groupStart = false;
        continue;
      }

      let j = i + 1;
      while (j < src.length && isLetter(src.charCodeAt(j))) j++;
      const word = src.slice(i + 1, j);
      let k = j;
      if (src[k] === "-") k++;
      while (k < src.length && isDigit(src.charCodeAt(k)) && k - j < 11) k++;
      const param = k > j ? Number.parseInt(src.slice(j, k), 10) : null;
      if (src[k] === " ") k++;
      i = k;

      if (groupStart && SKIP_DESTINATIONS.has(word)) state.skip = true;
      groupStart = false;
      if (word === "bin" && param !== null && param > 0) {
        i += param;
      } else if (word === "uc" && param !== null) {
        state.uc = Math.max(0, Math.min(param, 8));
      } else if (word === "u" && param !== null) {
        const code = param < 0 ? param + 65536 : param;
        const saved = pendingSkip;
        pendingSkip = 0;
        out(String.fromCharCode(code));
        pendingSkip = saved + state.uc;
      } else if (BREAKS[word] !== undefined) {
        out(BREAKS[word]!);
      }
    }
  } catch (e) {
    if (!(e instanceof StopWalk)) throw e;
  }
  return 1;
}
