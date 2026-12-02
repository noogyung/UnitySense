export interface GitBlameCommitInfo {
  sha: string;
  shortSha: string;
  author: string;
  authorMail: string;
  authorTime: number; // Unix seconds
  authorTz: string;
  summary: string;
  isUncommitted: boolean;
}

export interface GitBlameLineInfo {
  lineNumber: number; // 1-based line number in current file
  commit: GitBlameCommitInfo;
  isGroupStart: boolean;
}

const UNCOMMITTED_SHA_RE = /^0{40,64}$/;
const HEADER_RE = /^([0-9a-f]{40,64})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/;

export function parseGitBlamePorcelain(output: string): GitBlameLineInfo[] {
  if (!output) return [];

  const rawLines = output.split(/\r?\n/);
  const commits = new Map<string, GitBlameCommitInfo>();
  const results: GitBlameLineInfo[] = [];

  let currentSha: string | null = null;
  let currentLineNumber = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line) continue;

    if (line.startsWith('\t')) {
      if (currentSha && currentLineNumber > 0) {
        const commit = commits.get(currentSha) ?? {
          sha: currentSha,
          shortSha: currentSha.slice(0, 8),
          author: UNCOMMITTED_SHA_RE.test(currentSha) ? 'Not Committed Yet' : 'Unknown',
          authorMail: '',
          authorTime: 0,
          authorTz: '+0000',
          summary: '',
          isUncommitted: UNCOMMITTED_SHA_RE.test(currentSha),
        };
        const prev = results.length > 0 ? results[results.length - 1] : undefined;
        const isGroupStart = !prev || prev.commit.sha !== commit.sha || prev.lineNumber + 1 !== currentLineNumber;
        results.push({
          lineNumber: currentLineNumber,
          commit,
          isGroupStart,
        });
      }
      currentSha = null;
      currentLineNumber = 0;
      continue;
    }

    if (!currentSha) {
      const m = HEADER_RE.exec(line);
      if (m) {
        const sha = m[1];
        currentSha = sha;
        currentLineNumber = Number.parseInt(m[3], 10);
        if (!commits.has(sha)) {
          const isUncommitted = UNCOMMITTED_SHA_RE.test(sha);
          commits.set(sha, {
            sha,
            shortSha: isUncommitted ? '00000000' : sha.slice(0, 8),
            author: isUncommitted ? 'Not Committed Yet' : 'Unknown',
            authorMail: '',
            authorTime: 0,
            authorTz: '+0000',
            summary: '',
            isUncommitted,
          });
        }
      }
      continue;
    }

    const commit = commits.get(currentSha);
    if (!commit) continue;

    const spaceIdx = line.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const key = line.slice(0, spaceIdx);
    const val = line.slice(spaceIdx + 1);

    if (key === 'author') {
      commit.author = commit.isUncommitted ? 'Not Committed Yet' : val;
    } else if (key === 'author-mail') {
      commit.authorMail = val.replace(/^<|>$/g, '');
    } else if (key === 'author-time') {
      const parsed = Number.parseInt(val, 10);
      if (!Number.isNaN(parsed)) commit.authorTime = parsed;
    } else if (key === 'author-tz') {
      commit.authorTz = val;
    } else if (key === 'summary') {
      commit.summary = val;
    }
  }

  return results;
}

export * from './gitBlameFormatter.ts';
