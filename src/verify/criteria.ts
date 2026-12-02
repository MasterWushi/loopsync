export interface AcceptanceCriterion {
  id: string;
  text: string;
}

function stripCheckbox(text: string): string {
  return text.replace(/^(\s*(?:[-*]|\d+[.)])\s+)?\[[ xX]\]\s+/, "$1");
}

function criterionKey(line: string): { id: string; text: string } | null {
  const normalized = stripCheckbox(line);
  const marker = normalized.match(
    /^\s*(?:[-*]|\d+[.)])?\s*\*\*(AC-[A-Za-z0-9_-]+)\*\*\s*(?:[—–:.-]\s*)?(.+?)\s*$/
  );
  if (marker) {
    return { id: marker[1]!, text: marker[2]!.trim() };
  }
  const bare = normalized.match(
    /^\s*(?:[-*]|\d+[.)])?\s*(AC-[A-Za-z0-9_-]+)\s*(?:[—–:.-]\s+)(.+?)\s*$/
  );
  if (bare) {
    return { id: bare[1]!, text: bare[2]!.trim() };
  }
  return null;
}

function fallbackCriterion(line: string): string | null {
  const item = stripCheckbox(line);
  const numbered = item.match(/^\s*\d+[.)]\s+(.+?)\s*$/);
  if (numbered) {
    return numbered[1]!.trim();
  }
  const bulleted = item.match(/^\s*[-*]\s+(.+?)\s*$/);
  if (bulleted) {
    return bulleted[1]!.trim();
  }
  return null;
}

/**
 * Read `## Acceptance Criteria` from a SPEC.md. Uses explicit `AC-n` ids when
 * present; otherwise numbered or bulleted lines become `AC-1` .. `AC-n`.
 */
export function parseAcceptanceCriteria(specMarkdown: string): AcceptanceCriterion[] {
  const lines = specMarkdown.split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^##\s+Acceptance Criteria\s*$/i.test(lines[index]!.trim())) {
      start = index + 1;
      break;
    }
  }
  if (start < 0) {
    return [];
  }

  const section: string[] = [];
  let inFence = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    if (/^#{1,6}\s+/.test(line.trim())) {
      break;
    }
    section.push(line);
  }

  const identified: AcceptanceCriterion[] = [];
  for (const line of section) {
    const parsed = criterionKey(line);
    if (parsed) {
      identified.push(parsed);
    }
  }
  if (identified.length > 0) {
    return identified;
  }

  const fallback: AcceptanceCriterion[] = [];
  for (const line of section) {
    const text = fallbackCriterion(line);
    if (text) {
      fallback.push({ id: `AC-${fallback.length + 1}`, text });
    }
  }
  return fallback;
}
