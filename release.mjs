import fs from 'node:fs';
import {createHash} from 'node:crypto';
export const VERSION='2.5.4',APK_VERSION_CODE=35;
export function releaseInfo(){const file=new URL('./public/downloads/component-hub.apk',import.meta.url),bytes=fs.readFileSync(file);return {version:VERSION,apkVersion:VERSION,apkVersionCode:APK_VERSION_CODE,url:'/downloads/component-hub.apk',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,notes:'元件库可隐藏零库存，优化出入库响应与云端读取；回执中断先核对流水，待确认单可按原单号重试。'};}
