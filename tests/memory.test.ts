import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory.js';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'luckin-')), 'config.json');

describe('MemoryStore', () => {
  it('文件不存在时返回空配置', () => {
    const store = new MemoryStore(tmpFile());
    expect(store.get()).toEqual({});
  });

  it('update 持久化到磁盘，新实例可读回', () => {
    const file = tmpFile();
    const a = new MemoryStore(file);
    a.update(c => { c.tastePreferences = { temperature: '冰' }; });
    const b = new MemoryStore(file);
    expect(b.get().tastePreferences).toEqual({ temperature: '冰' });
  });

  it('损坏的 JSON 文件按空配置处理', () => {
    const file = tmpFile();
    const a = new MemoryStore(file);
    a.update(c => { c.tastePreferences = { sugar: '不另外加糖' }; });
    // 模拟损坏
    writeFileSync(file, '{not json');
    const b = new MemoryStore(file);
    expect(b.get()).toEqual({});
  });
});
