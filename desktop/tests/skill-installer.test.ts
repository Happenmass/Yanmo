import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectSkillTargets, installSkill, uninstallSkill } from '../skill-installer';

test('skill-installer 支持四态检测、安全升级、自定义修改保护与卸载', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanmo-skill-installer-'));
  const bundledDir = join(dir, 'bundled');
  const homeDir = join(dir, 'home');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  try {
    writeFileSync(join(bundledDir, 'SKILL.md'), '# Skill v1\n', 'utf8');

    // 1. Initially all targets not_installed
    const initial = inspectSkillTargets(bundledDir, homeDir);
    assert.equal(initial.length, 3);
    assert.ok(initial.every(t => t.status === 'not_installed'));

    // 2. Install into agents -> up_to_date
    const installed = installSkill(bundledDir, 'agents', { appVersion: '1.0.7', homeDir });
    assert.equal(installed.installed, true);
    const agentsState = installed.targets.find(t => t.id === 'agents')!;
    assert.equal(agentsState.status, 'up_to_date');
    assert.equal(agentsState.installedVersion, '1.0.7');

    // 3. Bundled Skill updates -> status becomes outdated, install updates cleanly without confirmation
    writeFileSync(join(bundledDir, 'SKILL.md'), '# Skill v2\n', 'utf8');
    const outdated = inspectSkillTargets(bundledDir, homeDir).find(t => t.id === 'agents')!;
    assert.equal(outdated.status, 'outdated');
    const updated = installSkill(bundledDir, 'agents', { appVersion: '1.0.8', homeDir });
    assert.equal(updated.installed, true);
    assert.equal(readFileSync(join(outdated.targetDir, 'SKILL.md'), 'utf8'), '# Skill v2\n');

    // 4. User manually edits installed SKILL.md -> custom_modified, refuses overwrite unless force=true
    writeFileSync(join(outdated.targetDir, 'SKILL.md'), '# User customized\n', 'utf8');
    const custom = inspectSkillTargets(bundledDir, homeDir).find(t => t.id === 'agents')!;
    assert.equal(custom.status, 'custom_modified');

    const blocked = installSkill(bundledDir, 'agents', { appVersion: '1.0.9', homeDir });
    assert.equal(blocked.installed, false);
    assert.equal(blocked.needsConfirmation, true);
    assert.equal(readFileSync(join(outdated.targetDir, 'SKILL.md'), 'utf8'), '# User customized\n');

    const forced = installSkill(bundledDir, 'agents', { appVersion: '1.0.9', force: true, homeDir });
    assert.equal(forced.installed, true);
    assert.equal(readFileSync(join(outdated.targetDir, 'SKILL.md'), 'utf8'), '# Skill v2\n');

    // 5. Uninstall blocks on custom_modified without force, preserves user-owned extra files, and cleans up empty dir
    writeFileSync(join(outdated.targetDir, 'SKILL.md'), '# Edited again\n', 'utf8');
    const extraFile = join(outdated.targetDir, 'notes.txt');
    writeFileSync(extraFile, 'keep-me', 'utf8');

    const blockedUninstall = uninstallSkill(bundledDir, 'agents', { homeDir });
    assert.equal(blockedUninstall.uninstalled, false);
    assert.equal(blockedUninstall.needsConfirmation, true);
    assert.equal(existsSync(join(outdated.targetDir, 'SKILL.md')), true);

    const forcedUninstall = uninstallSkill(bundledDir, 'agents', { force: true, homeDir });
    assert.equal(forcedUninstall.uninstalled, true);
    assert.equal(forcedUninstall.targets.find(t => t.id === 'agents')!.status, 'not_installed');
    assert.equal(existsSync(join(outdated.targetDir, 'SKILL.md')), false);
    assert.equal(readFileSync(extraFile, 'utf8'), 'keep-me');

    // Removing the non-managed file lets a clean uninstall remove the empty dir
    rmSync(extraFile);
    installSkill(bundledDir, 'agents', { appVersion: '1.0.9', homeDir });
    const cleanUninstall = uninstallSkill(bundledDir, 'agents', { homeDir });
    assert.equal(cleanUninstall.uninstalled, true);
    assert.equal(existsSync(outdated.targetDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
