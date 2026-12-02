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
