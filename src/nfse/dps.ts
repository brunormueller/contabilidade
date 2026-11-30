// Monta a DPS (Declaração de Prestação de Serviço) no leiaute nacional, sem assinatura.
// Cada escolha abaixo vem do XSD (xsd/) ou de uma regra do Anexo I citada pelo código.
import type { Endereco } from "../domain/planilha.js";
import type { Ambiente } from "../env.js";
import { LAYOUTS, exigeEnderecoImovel, exigeIbsCbs, sobreImovel } from "./ambiente.js";
import { g, t } from "./xml.js";

export const NS = "http://www.sped.fazenda.gov.br/nfse";
export const VERSAO = "1.01";
export const VER_APLIC = "nfse-lote-1.0";

export type IbsCbs = { cst: string; cClassTrib: string; cIndOp?: string; indDest: "0" | "1"; indFinal?: "0" | "1" };

export type EmpresaDps = {
  cnpj: string;
  im: string;
  ibge: string;
  cLocPrestacao: string; // vazio = município da empresa
  pTotTribSN: number | null; // centésimos de %, como no banco (6,00% = 600)
  ibsCbs: IbsCbs | null;
};

export type NotaDps = {
  serie: string;
  nDps: number;
  competencia: string;
  tomadorDoc: string;
  tomadorNome: string;
  tomadorEmail: string;
  tomadorEnd?: Endereco | null;
  descricao: string;
  cTribNac: string;
  cNbs: string;
  valor: number; // centavos
  issRetido: boolean;
  aliqIss: number | null; // centésimos de %
  vInssRet: number; // centavos
};

/** "DPS" + município (7) + tipo de inscrição (2 = CNPJ) + CNPJ (14) + série (5) + número (15). TSIdDPS. */
export const idDps = (ibge: string, cnpj: string, serie: string, nDps: number) =>
  `DPS${ibge}2${cnpj}${serie.padStart(5, "0")}${String(nDps).padStart(15, "0")}`;

/** TSDateTimeUTC: AAAA-MM-DDThh:mm:ss±hh:mm, no horário de Brasília e sem milissegundos. */
export function dhBrasilia(d: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23", timeZoneName: "longOffset",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const off = String(p.timeZoneName).replace("GMT", "") || "+00:00";
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`;
}

const dec2 = (centavos: number) => (centavos / 100).toFixed(2);

export class ConfigIncompleta extends Error {}

export function montarDps(a: { empresa: EmpresaDps; nota: NotaDps; ambiente: Ambiente; dhEmi: Date }) {
  const { empresa: e, nota: n, ambiente } = a;
  const lay = LAYOUTS[ambiente];
  // E0712: ME/EPP não pode usar indTotTrib; fica pTotTribSN
  if (e.pTotTribSN == null) throw new ConfigIncompleta("Configure o percentual aproximado de tributos do Simples Nacional (pTotTribSN).");
  const comIbsCbs = e.ibsCbs != null;
  if (!comIbsCbs && exigeIbsCbs(ambiente, n.competencia))
    throw new ConfigIncompleta("Configure a classificação de IBS/CBS: obrigatória neste ambiente para competência a partir de 01/10/2026 (E0855).");
  if (comIbsCbs && !n.cNbs) throw new ConfigIncompleta("Informe o código NBS: obrigatório quando a nota leva IBS/CBS.");
  if (comIbsCbs && lay.cIndOpObrigatorio && !e.ibsCbs!.cIndOp) throw new ConfigIncompleta("Configure o cIndOp do IBS/CBS: obrigatório no leiaute deste ambiente.");
  if (n.issRetido && n.aliqIss == null) throw new ConfigIncompleta("ISS retido sem alíquota.");

  const id = idDps(e.ibge, e.cnpj, n.serie, n.nDps);
  const tomaDoc = n.tomadorDoc.length === 11 ? t("CPF", n.tomadorDoc) : t("CNPJ", n.tomadorDoc);

  const cServ = g(
    "cServ",
    t("cTribNac", n.cTribNac),
    lay.descAntesDoNbs && t("xDescServ", n.descricao),
    t("cNBS", n.cNbs),
    !lay.descAntesDoNbs && t("xDescServ", n.descricao),
  );

  const ibs = e.ibsCbs;
  // o imóvel atendido é o endereço do tomador
  const comEndereco = exigeEnderecoImovel(ambiente, ibs?.cIndOp);
  const end = n.tomadorEnd;
  if (comEndereco && !end) throw new ConfigIncompleta("Informe o endereço do tomador: este indicador de operação exige o endereço do imóvel (E0938).");
  // Serviço em imóvel (limpeza de piscina, subitem 7.10: ISS devido onde é executado, LC 116 art. 3º):
  // o local da prestação é o município do imóvel atendido, não o da empresa.
  const noImovel = sobreImovel(ibs?.cIndOp) || n.cTribNac.startsWith("0710");
  const cLocPrestacao = (noImovel && end?.cMun) || e.cLocPrestacao || e.ibge;
  const endImovel = (x: NonNullable<typeof end>) =>
    g("end", t("CEP", x.cep), t("xLgr", x.xLgr), t("nro", x.nro), t("xCpl", x.xCpl), t("xBairro", x.xBairro));
  const imovel = () =>
    lay.imovel === "endereco"
      ? end && g("imovel", endImovel(end))
      : g("imovel", t("cMun", end?.cMun ?? (e.cLocPrestacao || e.ibge)), comEndereco && end && g("gUnidImob", endImovel(end)));
  const xml =
    `<DPS xmlns="${NS}" versao="${VERSAO}">` +
    `<infDPS Id="${id}">` +
    t("tpAmb", lay.tpAmb) +
    t("dhEmi", dhBrasilia(a.dhEmi)) +
    t("verAplic", VER_APLIC) +
    t("serie", n.serie) +
    t("nDPS", n.nDps) +
    t("dCompet", n.competencia) +
    t("tpEmit", "1") + // emitente = prestador
    (lay.finNFSe === "infDPS" ? t("finNFSe", "0") : "") + // NFS-e regular
    t("cLocEmi", e.ibge) +
    // E0121/E0128: com tpEmit = 1 o prestador não leva nome nem endereço
    g(
      "prest",
      t("CNPJ", e.cnpj),
      t("IM", e.im),
      // ME/EPP apurando pelo SN; E0175: regEspTrib = 0 nesse caso
      g("regTrib", t("opSimpNac", "3"), t("regApTribSN", "1"), t("regEspTrib", "0")),
    ) +
    g(
      "toma",
      tomaDoc,
      t("xNome", n.tomadorNome),
      // E0237: obrigatório quando o tomador retém o ISS
      n.tomadorEnd &&
        g(
          "end",
          g("endNac", t("cMun", n.tomadorEnd.cMun), t("CEP", n.tomadorEnd.cep)),
          t("xLgr", n.tomadorEnd.xLgr),
          t("nro", n.tomadorEnd.nro),
          t("xCpl", n.tomadorEnd.xCpl),
          t("xBairro", n.tomadorEnd.xBairro),
        ),
      t("email", n.tomadorEmail),
    ) +
    // 0 = o destinatário é o próprio tomador (E0910: não enviamos o grupo "dest")
    (lay.indDest === "infDPS" ? t("indDest", ibs?.indDest ?? "0") : "") +
    g("serv", g("locPrest", t("cLocPrestacao", cLocPrestacao)), cServ) +
    g(
      "valores",
      g("vServPrest", t("vServ", dec2(n.valor))),
      g(
        "trib",
        // E0621/E0625: pAliq só quando o ISS é retido pelo tomador (tpRetISSQN = 2)
        g("tribMun", t("tribISSQN", "1"), t("tpRetISSQN", n.issRetido ? "2" : "1"), n.issRetido && t("pAliq", dec2(n.aliqIss!))),
        n.vInssRet > 0 && g("tribFed", t("vRetCP", dec2(n.vInssRet))),
        g("totTrib", t("pTotTribSN", dec2(e.pTotTribSN))),
      ),
    ) +
    (ibs
      ? g(
          "IBSCBS",
          lay.finNFSe === "IBSCBS" && t("finNFSe", "0"),
          t("indFinal", ibs.indFinal),
          t("cIndOp", ibs.cIndOp),
          lay.indDest === "IBSCBS" && t("indDest", ibs.indDest),
          sobreImovel(ibs.cIndOp) && imovel(),
          g(
            "valores",
            g("trib", lay.cstEmGIBSCBS
              ? g("gIBSCBS", t("CST", ibs.cst), t("cClassTrib", ibs.cClassTrib))
              : t("CST", ibs.cst) + t("cClassTrib", ibs.cClassTrib)),
          ),
        )
      : "") +
    `</infDPS></DPS>`;
  return { id, xml };
}
