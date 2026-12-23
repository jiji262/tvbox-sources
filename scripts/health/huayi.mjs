// 与客户端 JuziSources.huayiSources 一致，渠道名允许远端修改。
const HUAYI_IDS = new Set([
  "juzi_Ksvideo", "juzi_zijianm3u8", "juzi_bfzym3u8", "juzi_fym3u8",
  "juzi_bytedance", "juzi_Dong", "juzi_RRSP",
]);

export function isHuayi(line) {
  return line.protocol === "juzi-native" && HUAYI_IDS.has(line.id);
}
