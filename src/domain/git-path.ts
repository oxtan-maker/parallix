/**
 * Git patch metadata names files exactly, but its text form is lossy for a reader: names holding control
 * characters, quotes or backslashes are C-quoted, a name may contain " b/", and only LF ends a patch line.
 * Everything that must recover a file from patch text shares this vocabulary.
 */
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
const NEEDS_QUOTES = /[\u0000-\u001f"\\\u007f]/;
const ESCAPE_NAMES: Record<number, string> = { 7: 'a', 8: 'b', 9: 't', 10: 'n', 11: 'v', 12: 'f', 13: 'r', 34: '"', 92: '\\' };

/** Decodes a Git C-quoted name; an unquoted token is returned as it is. */
export function unquoteGitPath(token: string): string {
  if (!token.startsWith('"')) { return token; }
  const body = [...token.slice(1, -1)];
  const bytes: Buffer[] = [];
  for (let index = 0; index < body.length; index++) {
    if (body[index] !== '\\') { bytes.push(Buffer.from(body[index])); continue; }
    const octal = body.slice(index + 1, index + 4).join('').match(/^[0-7]{3}/);
    if (octal) { bytes.push(Buffer.from([parseInt(octal[0], 8)])); index += 3; continue; }
    bytes.push(Buffer.from([ESCAPES[body[++index]] ?? 63]));
  }
  return Buffer.concat(bytes).toString('utf8');
}

/** A header token for one side of a file: plain when the name is safe, C-quoted otherwise. */
export function gitHeaderSide(side: 'a' | 'b', name: string): string {
  if (!NEEDS_QUOTES.test(name)) { return `${side}/${name}`; }
  const escaped = [...`${side}/${name}`].map(char => {
    const code = char.codePointAt(0)!;
    if (ESCAPE_NAMES[code]) { return `\\${ESCAPE_NAMES[code]}`; }
    return code < 32 || code === 127 ? `\\${code.toString(8).padStart(3, '0')}` : char;
  }).join('');
  return `"${escaped}"`;
}

const withoutSide = (path: string, side: 'a' | 'b') => (path.startsWith(`${side}/`) ? path.slice(2) : path);

/** The exact file a Git metadata line names (`s`: U+2028, U+2029 and CR are name characters, not line ends), or undefined when the line is not path metadata. */
export function gitHeaderPath(line: string): string | undefined {
  if (line.startsWith('diff --git ')) {
    const rest = line.slice('diff --git '.length);
    // Equal sides fix the separator even when the name holds " b/"; a quoted side is delimited by its quotes.
    const equal = rest.match(/^a\/(.+) b\/\1$/s);
    if (equal) { return equal[1]; }
    const quoted = rest.match(new RegExp(`^(${QUOTED}|a/.*?) (${QUOTED}|b/.*)$`, 's')) ?? rest.match(new RegExp(`^(a/.*) (${QUOTED})$`, 's'));
    return quoted ? withoutSide(unquoteGitPath(quoted[2]), 'b') : rest.match(/^a\/(.*?) b\//s)?.[1];
  }
  const rename = line.match(/^(?:rename|copy) to (.*)$/s);
  if (rename) { return unquoteGitPath(rename[1]); }
  // Only the prefix of the matched side is Git's: a name such as b/package.json under a/ keeps its own b/.
  const side = line.match(new RegExp(`^(---|\\+\\+\\+) (${QUOTED}|[^"].*)$`, 's'));
  if (!side) { return undefined; }
  const name = unquoteGitPath(side[2].replace(/\t$/, ''));
  return name === '/dev/null' ? undefined : withoutSide(name, side[1] === '---' ? 'a' : 'b');
}

/** One text per file section. Only LF ends a patch line: a CR inside a changed line is content. */
export function gitPatchSections(patch: string): string[] {
  return patch.split(/(?<![^\n])(?=diff --git )/).filter(Boolean);
}

/** The file named by the metadata that precedes a section's first hunk, never by hunk content. */
export function gitSectionPath(section: string): string | undefined {
  let file: string | undefined;
  for (const line of section.split('\n')) {
    if (line.startsWith('@@')) { break; }
    file = gitHeaderPath(line) ?? file;
  }
  return file;
}

/** Every file a section's hunks compare, by either side (a rename that edits lists both names). */
export function gitSectionComparedPaths(section: string): string[] {
  const paths: string[] = [];
  for (const line of section.split('\n')) {
    if (line.startsWith('@@')) { break; }
    const path = line.startsWith('--- ') || line.startsWith('+++ ') ? gitHeaderPath(line) : undefined;
    if (path !== undefined && !paths.includes(path)) { paths.push(path); }
  }
  return paths;
}
