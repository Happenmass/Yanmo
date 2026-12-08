import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from './mcp-http';
import { isSkillTargetId, type SkillInstallStatus, type SkillTargetId, type SkillTargetState } from './shared';

interface SkillMetadata {
  version: string;
  sha256: string;
  installedAtMs: number;
}

const TARGET_SPECS: ReadonlyArray<{ id: SkillTargetId; label: string; relPath: string[] }> = [
  { id: 'agents', label: '通用 Agent (~/.agents/skills)', relPath: ['.agents', 'skills', 'yanmo-history'] },
  { id: 'claude', label: 'Claude Code (~/.claude/skills)', relPath: ['.claude', 'skills', 'yanmo-history'] },
  { id: 'gemini', label: 'Antigravity / Gemini (~/.gemini/config/skills)', relPath: ['.gemini', 'config', 'skills', 'yanmo-history'] },
];

const METADATA_FILE = '.yanmo-skill.json';
const sha256Hex = (content: Buffer | string) => createHash('sha256').update(content).digest('hex');

function readBundledSkill(bundledDir: string): { content: Buffer; sha256: string } {
  const skillPath = join(bundledDir, 'SKILL.md');
  if (!existsSync(skillPath)) throw new Error('内置 yanmo-history Skill 文件缺失，请重新构建言墨。');
  const content = readFileSync(skillPath);
  return { content, sha256: sha256Hex(content) };
}

function readMetadata(dir: string): SkillMetadata | undefined {
  const metaPath = join(dir, METADATA_FILE);
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<SkillMetadata>;
    if (typeof parsed.sha256 === 'string' && typeof parsed.version === 'string') {
      return {
        version: parsed.version,
        sha256: parsed.sha256,
        installedAtMs: typeof parsed.installedAtMs === 'number' ? parsed.installedAtMs : 0,
      };
    }
  } catch { /* Treat malformed metadata as absent. */ }
  return undefined;
}

function inspectWithBundled(bundledHash: string, homeDir: string): SkillTargetState[] {
  return TARGET_SPECS.map(spec => {
    const targetDir = join(homeDir, ...spec.relPath);
    const skillPath = join(targetDir, 'SKILL.md');
    if (!existsSync(skillPath)) return { id: spec.id, label: spec.label, targetDir, status: 'not_installed' };
    const existingHash = sha256Hex(readFileSync(skillPath));
    const meta = readMetadata(targetDir);
    if (existingHash === bundledHash) {
      return { id: spec.id, label: spec.label, targetDir, status: 'up_to_date', ...(meta?.version ? { installedVersion: meta.version } : {}) };
    }
    const status: SkillInstallStatus = meta && meta.sha256 === existingHash ? 'outdated' : 'custom_modified';
    return { id: spec.id, label: spec.label, targetDir, status, ...(meta?.version ? { installedVersion: meta.version } : {}) };
  });
}

function requireTarget(targets: SkillTargetState[], targetId: SkillTargetId): SkillTargetState {
  if (!isSkillTargetId(targetId)) throw new Error(`未知的 Skill 安装目标: ${String(targetId)}`);
  return targets.find(item => item.id === targetId)!;
}

/** Inspects install status across preset user Agent skill directories. */
export function inspectSkillTargets(bundledDir: string, homeDir = homedir()): SkillTargetState[] {
  return inspectWithBundled(readBundledSkill(bundledDir).sha256, homeDir);
}

/** Installs or updates the bundled yanmo-history Skill into a target directory with modification protection. */
export function installSkill(
  bundledDir: string,
  targetId: SkillTargetId,
  options: { appVersion?: string; force?: boolean; homeDir?: string } = {},
): { installed: boolean; needsConfirmation?: boolean; targets: SkillTargetState[] } {
  const homeDir = options.homeDir ?? homedir();
  const bundled = readBundledSkill(bundledDir);
  const current = inspectWithBundled(bundled.sha256, homeDir);
  const target = requireTarget(current, targetId);

  if (target.status === 'custom_modified' && !options.force) {
    return { installed: false, needsConfirmation: true, targets: current };
  }

  mkdirSync(target.targetDir, { recursive: true, mode: 0o755 });
  atomicWriteFileSync(join(target.targetDir, 'SKILL.md'), bundled.content, 0o644);
  const metaPayload: SkillMetadata = {
    version: options.appVersion || '1.0.0',
    sha256: bundled.sha256,
    installedAtMs: Date.now(),
  };
  atomicWriteFileSync(join(target.targetDir, METADATA_FILE), JSON.stringify(metaPayload, null, 2), 0o644);

  return { installed: true, targets: inspectWithBundled(bundled.sha256, homeDir) };
}

/** Removes managed files from the preset location while preserving custom modifications unless forced or non-managed extra files. */
export function uninstallSkill(
  bundledDir: string,
  targetId: SkillTargetId,
  options: { force?: boolean; homeDir?: string } = {},
): { uninstalled: boolean; needsConfirmation?: boolean; targets: SkillTargetState[] } {
  const homeDir = options.homeDir ?? homedir();
  const bundledHash = readBundledSkill(bundledDir).sha256;
  const current = inspectWithBundled(bundledHash, homeDir);
  const target = requireTarget(current, targetId);

  if (target.status === 'custom_modified' && !options.force) {
    return { uninstalled: false, needsConfirmation: true, targets: current };
  }

  for (const name of ['SKILL.md', METADATA_FILE]) {
    rmSync(join(target.targetDir, name), { force: true });
  }
  if (existsSync(target.targetDir) && readdirSync(target.targetDir).length === 0) {
    rmdirSync(target.targetDir);
  }
  return { uninstalled: true, targets: inspectWithBundled(bundledHash, homeDir) };
}
