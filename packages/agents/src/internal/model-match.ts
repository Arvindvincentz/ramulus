import { arr, type JsonObject, obj, str } from "./json.ts";

export { clampCanonicalEffort, matchModelOption, matchWireModelId } from "@ramulus/core";

/** Native catalogs can advertise the same Fast mode through several fields. Only expose the capability. */
export function nativeFastSupport(model: JsonObject): boolean | undefined {
  if (model.supportsFast === true || model.supportsFastMode === true) return true;
  if (model.supportsFast === false || model.supportsFastMode === false) return false;
  const sources = [model.serviceTiers, model.additionalSpeedTiers, model.supportedServiceTiers];
  if (!sources.some(Array.isArray)) return undefined;
  return sources.flatMap(arr).some((tier) => {
    const info = obj(tier);
    const value = str(tier) || str(info.id) || str(info.value) || str(info.name);
    return /^(fast|priority|ultrafast|highspeed|turbo|lightning)$/i.test(value.trim());
  });
}
