"use strict";

const codes = new Set((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
  "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" "));
const names = new Intl.DisplayNames(["zh-CN"], { type: "region" });

function countryCode(value) {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return codes.has(code) ? code : null;
}

function countryName(code) {
  return code === "CN" ? "中国大陆" : names.of(code);
}

function coordinateSystem(code) {
  return code === "CN" ? "GCJ-02" : "WGS-84";
}

function validPublicCoordinates(value, code) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Number.isFinite(value.lat) && Number.isFinite(value.lng) &&
    Math.abs(value.lat) <= 90 && Math.abs(value.lng) <= 180 &&
    value.coordinateSystem === coordinateSystem(code);
}

function administrativeArea(record, text, optional = false) {
  const input = record.countryCode;
  const code = input === undefined || input === "" ? "CN" : countryCode(input);
  if (!code) throw Object.assign(new Error("请填写有效的国家或地区代码"), { code: "INPUT", status: 400 });
  const domestic = code === "CN";
  const areaText = (value, label) => optional && (value === undefined || value === null || value === "")
    ? "待补充"
    : text(value, label);
  return {
    ...(input ? { countryCode: code } : {}),
    province: domestic ? areaText(record.province, "省") : "",
    city: areaText(record.city, "城市"),
    district: domestic ? areaText(record.district, "区县") : "",
  };
}

module.exports = { countryCode, countryName, coordinateSystem, validPublicCoordinates, administrativeArea };
