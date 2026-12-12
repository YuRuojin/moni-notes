import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { MoniSyncFailure } from '../model/MoniSyncModels';
import { moniSyncFailure } from './MoniWebDavClient';

const PASSWORD_ALIAS: string = 'moni-notes.webdav.password';
const NOT_FOUND: number = 24000002;

function encoded(text: string): Uint8Array {
  return new util.TextEncoder().encodeInto(text);
}

function isNotFound(error: Error): boolean {
  return (error as BusinessError).code === NOT_FOUND;
}

function storageFailure(action: string, error: Error): MoniSyncFailure {
  return moniSyncFailure('credential-storage',
    `无法${action}系统安全存储中的同步密码：${(error as BusinessError).message}`);
}

// 密码只保存在系统关键资产存储中，首次解锁后可读取
export async function moniReadPassword(): Promise<string | undefined> {
  const query: asset.AssetMap = new Map();
  query.set(asset.Tag.ALIAS, encoded(PASSWORD_ALIAS));
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
  try {
    const result: Array<asset.AssetMap> = await asset.query(query);
    if (result.length === 0) {
      return undefined;
    }
    const secret: Uint8Array = result[0].get(asset.Tag.SECRET) as Uint8Array;
    return util.TextDecoder.create('utf-8').decodeToString(secret);
  } catch (error) {
    if (isNotFound(error as Error)) {
      return undefined;
    }
    throw storageFailure('读取', error as Error);
  }
}

export async function moniHasPassword(): Promise<boolean> {
  const query: asset.AssetMap = new Map();
  query.set(asset.Tag.ALIAS, encoded(PASSWORD_ALIAS));
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ATTRIBUTES);
  try {
    await asset.query(query);
    return true;
  } catch (error) {
    if (isNotFound(error as Error)) {
      return false;
    }
    throw storageFailure('查询', error as Error);
  }
}

// 空密码表示服务器不需要登录，清除已保存的密码
export async function moniSavePassword(password: string): Promise<void> {
  if (password.length === 0) {
    await moniRemovePassword();
    return;
  }
  const attributes: asset.AssetMap = new Map();
  attributes.set(asset.Tag.SECRET, encoded(password));
  attributes.set(asset.Tag.ALIAS, encoded(PASSWORD_ALIAS));
  attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
  attributes.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
  try {
    await asset.add(attributes);
  } catch (error) {
    throw storageFailure('写入', error as Error);
  }
}

async function moniRemovePassword(): Promise<void> {
  const query: asset.AssetMap = new Map();
  query.set(asset.Tag.ALIAS, encoded(PASSWORD_ALIAS));
  try {
    await asset.remove(query);
  } catch (error) {
    if (!isNotFound(error as Error)) {
      throw storageFailure('清除', error as Error);
    }
  }
}
