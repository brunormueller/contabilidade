import type { Ambiente } from "../env.js";

// O que muda na DPS entre os ambientes, conforme os pacotes XSD e o Anexo I de cada um
// (xsd/LEIAME.md). Quando a NT 009 for para produção, copie o pacote novo para xsd/producao
// e iguale a linha de produção à de produção restrita.
export type Layout = {
  tpAmb: "1" | "2";
  xsdDir: string;
  /** onde fica finNFSe: no infDPS, sempre (NT 009), ou dentro do grupo IBSCBS, quando ele existe */
  finNFSe: "infDPS" | "IBSCBS";
  /** TCCServ: xDescServ vem antes de cNBS (layout de produção) ou depois (NT 009) */
  descAntesDoNbs: boolean;
  /** CST e cClassTrib dentro de valores/trib/gIBSCBS (produção) ou direto em valores/trib (NT 009) */
  cstEmGIBSCBS: boolean;
  /** onde fica indDest: no infDPS, depois do tomador e sempre, ou dentro do grupo IBSCBS */
  indDest: "infDPS" | "IBSCBS";
  /**
   * grupo IBSCBS/imovel, exigido para cIndOp de imóvel (E0932):
   * "municipio" = cMun e, para alguns códigos, gUnidImob com o endereço (NT 009);
   * "endereco" = o endereço direto no grupo (produção)
   */
  imovel: "municipio" | "endereco";
  /** cIndOp obrigatório no grupo IBSCBS */
  cIndOpObrigatorio: boolean;
  /** Regra E0855: grupo IBSCBS obrigatório a partir desta competência */
  ibsCbsObrigatorioDesde: string | null;
};

export const LAYOUTS: Record<Ambiente, Layout> = {
  producao: {
    tpAmb: "1", xsdDir: "producao", finNFSe: "IBSCBS", indDest: "IBSCBS", descAntesDoNbs: true, cstEmGIBSCBS: true, cIndOpObrigatorio: true, imovel: "endereco",
    ibsCbsObrigatorioDesde: null,
  },
  producao_restrita: {
    tpAmb: "2", xsdDir: "producao-restrita", finNFSe: "infDPS", indDest: "infDPS", descAntesDoNbs: false, cstEmGIBSCBS: false, cIndOpObrigatorio: false, imovel: "municipio",
    ibsCbsObrigatorioDesde: "2026-10-01",
  },
};

/** cIndOp 02xxxx = operação sobre bem imóvel (Anexo VII). */
export const sobreImovel = (cIndOp: string | undefined) => !!cIndOp?.startsWith("02");

// E0938: no layout "municipio", com estes códigos a DPS leva a unidade imobiliária com o endereço
const COM_UNIDADE = ["020101", "020201", "020301"];
export const exigeEnderecoImovel = (amb: Ambiente, cIndOp: string | undefined) =>
  LAYOUTS[amb].imovel === "endereco" ? sobreImovel(cIndOp) : COM_UNIDADE.includes(cIndOp ?? "");

export const exigeIbsCbs = (amb: Ambiente, competencia: string) => {
  const desde = LAYOUTS[amb].ibsCbsObrigatorioDesde;
  return desde != null && competencia >= desde;
};
