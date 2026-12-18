import fs from 'node:fs';
import {createHash} from 'node:crypto';
export const VERSION='2.5.3',APK_VERSION_CODE=34;
export function releaseInfo(){const file=new URL('./public/downloads/component-hub.apk',import.meta.url),bytes=fs.readFileSync(file);return {version:VERSION,apkVersion:VERSION,apkVersionCode:APK_VERSION_CODE,url:'/downloads/component-hub.apk',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,notes:'修复实时通知中断导致出库误判离线，支持出库表单内恢复连接，补齐批量关键元件确认。提交结果不明时请先核对流水。'};}
