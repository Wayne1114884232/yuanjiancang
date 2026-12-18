import fs from 'node:fs';
import {createHash} from 'node:crypto';
export const VERSION='2.5.6',APK_VERSION_CODE=37;
export function releaseInfo(){const file=new URL('./public/downloads/component-hub.apk',import.meta.url),bytes=fs.readFileSync(file);return {version:VERSION,apkVersion:VERSION,apkVersionCode:APK_VERSION_CODE,url:'/downloads/component-hub.apk',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,notes:'出入库增量同步，减少数据库往返；支持标签匹配已有元件、连续入库、离线草稿、撤销和连接诊断。'};}
