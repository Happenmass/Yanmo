import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findUpdate, UpdateError } from '../updates';

function macRelease(version: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    assets: [{
      name: 'Yanmo-' + version + '-mac-arm64.zip',
      state: 'uploaded',
      browser_download_url: 'https://github.com/Happenmass/Yanmo/releases/download/v' + version + '/Yanmo-' + version + '-mac-arm64.zip',
      digest: 'sha256:' + 'a'.repeat(64),
      size: 123,
    }],
    ...extra,
  };
}

function releases(...items: unknown[]): typeof fetch {
  return async (input) => {
    assert.equal(
      String(input),
      'https://api.github.com/repos/Happenmass/Yanmo/releases?per_page=30',
    );
    return Response.json(items);
  };
}

test('本地测试版本按公开基础版本比较更新', async () => {
  assert.equal(await findUpdate('0.4.13+local.1', releases(macRelease('0.4.13'))), undefined);
  assert.equal(await findUpdate('0.4.13+local.1', releases(macRelease('0.4.12'))), undefined);
  assert.equal((await findUpdate('0.4.13+local.1', releases(macRelease('0.4.14'))))?.version, '0.4.14');
});

test('跳过 Android、草稿与预发布版本并选取最新 Mac 稳定版', async () => {
  const fetcher = releases(
    { tag_name: 'android-v1.15.94-yanmo.27', draft: false, prerelease: false, assets: [] },
    macRelease('1.0.11', { draft: true }),
    macRelease('1.0.12', { prerelease: true }),
    macRelease('1.0.9'),
    macRelease('1.0.10'),
  );
  const update = await findUpdate('1.0.9', fetcher);
  assert.equal(update?.version, '1.0.10');
  assert.equal(await findUpdate('1.0.10', fetcher), undefined);
});

test('无有效 Mac 版本或返回格式异常时报错', async () => {
  await assert.rejects(
    findUpdate('1.0.9', releases({ tag_name: 'android-v1.15.94-yanmo.27', assets: [] })),
    (err: unknown) => err instanceof UpdateError && err.message === 'GitHub 返回的版本信息无效。',
  );
  await assert.rejects(
    findUpdate('1.0.9', async () => Response.json({ message: 'unexpected object' })),
    (err: unknown) => err instanceof UpdateError && err.message === 'GitHub 返回的版本信息无效。',
  );
  await assert.rejects(
    findUpdate('1.0.9', async () => new Response('not-json', { status: 200 })),
    (err: unknown) => err instanceof UpdateError && err.message === 'GitHub 返回的版本信息无效。',
  );
});
