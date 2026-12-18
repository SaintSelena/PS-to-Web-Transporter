const safeRequire = <T = any>(moduleName: string): T | Record<string, never> => {
  try {
    return require(moduleName) as T;
  } catch {
    return {};
  }
};

export const uxp = require("uxp") as typeof import("uxp");
export const photoshop = safeRequire<typeof import("photoshop")>("photoshop") as typeof import("photoshop");
