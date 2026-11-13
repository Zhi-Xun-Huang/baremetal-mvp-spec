// Display-only: the BMC's own management video chip shows up as a "GPU" in the
// hardware inventory, but it is not a compute GPU, so the UI leaves it out.
// The inventory, burn-in and acceptance data are untouched.
// Vendors of BMC video chips seen in servers: ASPEED (AST2x00), Matrox (G200 family,
// also the core of ServerEngines/Emulex Pilot), Nuvoton, XGI (Volari Z), Silicon Motion (SM750).
const BMC_VIDEO = /\b(aspeed|ast[0-9]{4}|matrox|mga\s?g200|serverengines|pilot\s?[234]|nuvoton|xgi|volari|silicon motion|sm750)\b/i
export function isBmcVideo(model: string | null | undefined): boolean {
  return typeof model === 'string' && BMC_VIDEO.test(model)
}
