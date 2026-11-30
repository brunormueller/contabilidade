import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { guardarCertificado } from "../src/cert/certificado.js";
import { lerPfx } from "../src/cert/pfx.js";
import type { DB } from "../src/db/client.js";
import { empresa, notaDocumentos, notas, receber } from "../src/db/schema.js";
import { conferirAssinatura } from "../src/nfse/assinatura.js";
import { MAX_TENTATIVAS, processarFila } from "../src/nfse/fila.js";
import { gerarPfx } from "./certTeste.js";
import { app } from "../src/app.js";
import { comoContador, comoEmpresa } from "./cliente.js";
import { CNPJ_EMPRESA, cenarioBase } from "./helpers.js";
import { instalarSefinFake } from "./sefinFake.js";

type Resumo = { id: string; qtd: number; pendentes: number; contagem: Record<string, number> };
type NotaApi = { id: string; nDPS: number; status: string; numero: string | null; chaveAcesso: string | null; erro: { origem: string; mensagem: string } | null };

let d: DB;
let empresaId: string;
let sefin: ReturnType<typeof instalarSefinFake>;
const cert = gerarPfx({ cnpj: CNPJ_EMPRESA });
const AMB = { ambiente: "producao_restrita" as const };

beforeEach(async () => {
  let adm: { id: string };
  ({ d, empresaId, adm } = await cenarioBase());
  // códigos de IBS/CBS fictícios, só com o formato do XSD
  await d.update(empresa).set({ cTribNacPadrao: "010701", cNbsPadrao: "115021000", pTotTribSn: 600, ibsCbs: { cst: "000", cClassTrib: "000001", indDest: "0" } });
  const [u] = await d.select().from(empresa);
  await d.transaction((tx) => guardarCertificado(tx, { empresaId, cnpjEmpresa: u!.cnpj, pfx: cert.pfx, senha: cert.senha, usuarioId: adm.id }));
  sefin = instalarSefinFake();
});

const linha = (o: Record<string, unknown> = {}) => ({ tomador_documento: "11.444.777/0001-61", tomador_nome: "Metalúrgica Itapocu", descricao: "Manutenção", valor: "1.000,00", ...o });

async function novoLote(linhas = [linha(), linha({ tomador_nome: "Outro Cliente", valor: "250,50" })]) {
  const c = await comoEmpresa();
  const r = await c.post("/api/lotes", { chave: randomUUID(), arquivo: "novembro.xlsx", linhas });
  expect(r.status).toBe(201);
  return { c, lote: ((await r.json()) as { lote: Resumo }).lote };
}
const notasDe = async (c: Awaited<ReturnType<typeof comoEmpresa>>, id: string) =>
  ((await (await c.get(`/api/lotes/${id}`)).json()) as { notas: NotaApi[] }).notas;
const vencerEspera = () => d.update(notas).set({ proximaTentativaEm: new Date(Date.now() - 1000) }).where(eq(notas.status, "verificar"));

describe("criar lote", () => {
  it("cria uma nota por linha válida, com DPS em sequência, e ignora as com erro", async () => {
    const c = await comoEmpresa();
    const r = await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha(), linha({ valor: "0" }), linha({ valor: "10" })] });
    expect(r.status).toBe(201);
    const b = (await r.json()) as { lote: Resumo; ignoradas: { linha: number; erros: string[] }[] };
    expect(b.lote).toMatchObject({ qtd: 2, pendentes: 2, contagem: { fila: 2 } });
    expect(b.ignoradas).toEqual([{ linha: 3, erros: ["Valor deve ser maior que zero"] }]);
    const ns = await notasDe(c, b.lote.id);
    expect(ns.map((n) => n.nDPS)).toEqual([1, 2]);
    expect((await (await c.get("/api/empresa")).json()) as { proxDPS: number }).toMatchObject({ proxDPS: 3 });
  });

  it("mesma chave de envio não cria outro lote; chave repetida com outro conteúdo é recusada", async () => {
    const c = await comoEmpresa();
    const corpo = { chave: randomUUID(), linhas: [linha()] };
    const [a, b] = await Promise.all([c.post("/api/lotes", corpo), c.post("/api/lotes", corpo)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await d.$count(notas)).toBe(1);
    expect((await c.post("/api/lotes", { ...corpo, linhas: [linha({ valor: "5" })] })).status).toBe(409);
  });

  it("recusa com pendências de configuração e sem gastar número de DPS", async () => {
    await d.update(empresa).set({ pTotTribSn: null });
    const c = await comoEmpresa();
    const r = await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha()] });
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toMatch(/pTotTribSN/);
    expect((await (await c.get("/api/empresa")).json()) as { proxDPS: number }).toMatchObject({ proxDPS: 1 });
  });

  it("a DPS sai com a emissão um pouco atrás do relógio, para a Sefin não a ver no futuro (E0008)", async () => {
    const { c, lote } = await novoLote([linha()]);
    const antes = Date.now();
    await c.post(`/api/lotes/${lote.id}/processar`);
    const [n] = await d.select().from(notas);
    expect(n!.dhEmi!.getTime()).toBeLessThanOrEqual(antes - 60_000);
  });

  it("mudar o município da empresa atualiza o Id das notas que ainda não saíram", async () => {
    const { c, lote } = await novoLote();
    const atual = (await (await c.get("/api/empresa")).json()) as Record<string, unknown>;
    const corpo = { razao: "Empresa", cnpj: CNPJ_EMPRESA, im: "", cServPadrao: "010701", cNBSPadrao: "115021000", aliqIss: null, vencDias: 10, serie: "900", proxDPS: 3, cLocPrestacao: "4206504", ibge: "4206504" };
    expect((await c.put("/api/empresa", { ...corpo, ibge: "42" })).status).toBe(400);
    expect((await c.put("/api/empresa", corpo)).status).toBe(200);
    expect(atual.ibge).toBe("4208906");
    expect(await (await c.get("/api/empresa")).json()).toMatchObject({ ibge: "4206504", cLocPrestacao: "4206504" });
    const ids = (await d.select().from(notas)).map((n) => n.idDps);
    expect(ids.every((i) => i.startsWith(`DPS42065042${CNPJ_EMPRESA}`) && i.length === 45)).toBe(true);
    await c.post(`/api/lotes/${lote.id}/processar`);
    expect(sefin.chamadas.emitir.sort()).toEqual(ids.sort());
  });

  it("reenvia uma nota só; as outras rejeitadas continuam paradas", async () => {
    const { c, lote } = await novoLote();
    await d.update(notas).set({ status: "rejeitada" });
    const [a, b] = await notasDe(c, lote.id);
    expect((await c.post(`/api/lotes/${lote.id}/reprocessar`, { notaId: "x" })).status).toBe(400);
    const r = (await (await c.post(`/api/lotes/${lote.id}/reprocessar`, { notaId: b!.id })).json()) as { reprocessadas: number };
    expect(r.reprocessadas).toBe(1);
    await c.post(`/api/lotes/${lote.id}/processar`);
    const depois = await notasDe(c, lote.id);
    expect(depois.map((n) => [n.id, n.status])).toEqual([[a!.id, "rejeitada"], [b!.id, "autorizada"]]);
  });

  it("não emite de novo o mesmo CPF/CNPJ no mês sem confirmação; cancelada e rejeitada não contam", async () => {
    const { c } = await novoLote([linha()]);
    type Rows = { rows: { repetida: string | null; aviso: string | null }[] };
    const outra = linha({ tomador_documento: "529.982.247-25" });
    const planilha = [linha({ valor: "5" }), outra, { ...outra }, linha({ tomador_documento: "529.982.247-25", valor: "9" })];
    const v = (await (await c.post("/api/lotes/validar", { linhas: planilha })).json()) as Rows;
    expect(v.rows.map((r) => [r.repetida, r.aviso])).toEqual([
      [expect.stringMatching(/Já existe uma nota na fila/), null],
      [null, null],
      [expect.stringMatching(/Linha igual à linha 3/), null],
      [null, expect.stringMatching(/mesmo CPF/)],
    ]);

    const r = await c.post("/api/lotes", { chave: randomUUID(), linhas: planilha });
    const b = (await r.json()) as { lote: Resumo; ignoradas: { linha: number }[] };
    expect([b.lote.qtd, b.ignoradas.map((i) => i.linha)]).toEqual([2, [2, 4]]);
    const so = await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha()] });
    expect(so.status).toBe(400);
    expect(JSON.stringify(await so.json())).toMatch(/já têm nota/);
    expect((await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha()], incluirRepetidas: true })).status).toBe(201);

    await d.update(notas).set({ status: "cancelada" });
    expect((await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha()] })).status).toBe(201);
  });

  it("não reenvia rejeitada de cliente que já saiu por outro lote", async () => {
    const { c, lote } = await novoLote([linha()]);
    await d.update(notas).set({ status: "rejeitada" });
    await c.post("/api/lotes", { chave: randomUUID(), linhas: [linha()] });
    const r = (await (await c.post(`/api/lotes/${lote.id}/reprocessar`)).json()) as { reprocessadas: number; bloqueadas: string[] };
    expect(r).toMatchObject({ reprocessadas: 0, bloqueadas: ["Metalúrgica Itapocu"] });
  });

  it("contador importa, processa e reprocessa o lote", async () => {
    const k = await comoContador();
    const r = await k.post("/api/lotes", { chave: randomUUID(), linhas: [linha()] });
    expect(r.status).toBe(201);
    const { lote } = (await r.json()) as { lote: Resumo };
    expect((await k.post(`/api/lotes/${lote.id}/processar`)).status).toBe(200);
    expect((await k.post(`/api/lotes/${lote.id}/reprocessar`)).status).toBe(200);
  });
});

describe("processar", () => {
  it("autoriza, guarda XML enviado e devolvido e cria a conta a receber com o valor líquido", async () => {
    const { c, lote } = await novoLote();
    const r = (await (await c.post(`/api/lotes/${lote.id}/processar`)).json()) as Resumo & { rodada: { processadas: number } };
    expect(r).toMatchObject({ pendentes: 0, contagem: { autorizada: 2 }, rodada: { processadas: 2 } });
    const ns = await notasDe(c, lote.id);
    expect(ns.every((n) => n.numero && n.chaveAcesso && !n.erro)).toBe(true);

    const contas = await d.select().from(receber);
    expect(contas.map((x) => [x.descricao, x.valor, x.cliente]).sort()).toEqual([
      ["NFS-e nº 1", 1000_00, "Metalúrgica Itapocu"],
      ["NFS-e nº 2", 250_50, "Outro Cliente"],
    ]);
    const docs = await d.select().from(notaDocumentos).where(eq(notaDocumentos.notaId, ns[0]!.id));
    expect(docs.map((x) => x.tipo).sort()).toEqual(["dps", "nfse", "resposta"]);
    const dps = docs.find((x) => x.tipo === "dps")!.conteudo;
    expect(conferirAssinatura(dps, "infDPS", lerPfx(cert.pfx, cert.senha).certPem)).toBe(true);
  });

  it("processa em pedaços: cada chamada respeita o limite e a seguinte continua", async () => {
    const { lote } = await novoLote();
    expect((await processarFila(d, { ...AMB, loteId: lote.id }, { max: 1 })).processadas).toBe(1);
    expect((await processarFila(d, { ...AMB, loteId: lote.id }, { max: 1 })).processadas).toBe(1);
    expect((await processarFila(d, { ...AMB, loteId: lote.id })).processadas).toBe(0);
    expect(sefin.chamadas.emitir).toHaveLength(2);
  });

  it("rejeição fica com o motivo; reprocessar consulta a Sefin antes de reenviar", async () => {
    const { c, lote } = await novoLote([linha()]);
    sefin.roteiro.emitir.push("rejeita");
    await c.post(`/api/lotes/${lote.id}/processar`);
    let [n] = await notasDe(c, lote.id);
    expect(n).toMatchObject({ status: "rejeitada", erro: { origem: "sefin", mensagem: "E9999: Rejeição simulada" } });
    expect(await d.$count(receber)).toBe(0);

    const rp = (await (await c.post(`/api/lotes/${lote.id}/reprocessar`)).json()) as { reprocessadas: number };
    expect(rp.reprocessadas).toBe(1);
    await c.post(`/api/lotes/${lote.id}/processar`);
    [n] = await notasDe(c, lote.id);
    expect(n!.status).toBe("autorizada");
    expect(sefin.chamadas.consultarDps).toHaveLength(1);
    expect(sefin.chamadas.emitir).toHaveLength(2);
  });

  it("timeout depois de a Sefin gerar a nota: não reenvia, busca pela DPS e autoriza uma vez só", async () => {
    const { c, lote } = await novoLote([linha()]);
    sefin.roteiro.emitir.push("gera_sem_responder");
    await c.post(`/api/lotes/${lote.id}/processar`);
    const [n] = await notasDe(c, lote.id);
    expect(n!.status).toBe("verificar");
    // ainda esperando: chamar de novo não faz nada
    expect((await processarFila(d, AMB)).processadas).toBe(0);

    await vencerEspera();
    await c.post(`/api/lotes/${lote.id}/processar`);
    expect((await notasDe(c, lote.id))[0]!.status).toBe("autorizada");
    expect(sefin.chamadas.emitir).toHaveLength(1);
    expect(sefin.chamadas.consultarNfse).toHaveLength(1);
    expect(sefin.geradas.size).toBe(1);
    expect(await d.$count(receber)).toBe(1);
  });

  it("timeout sem gerar: consulta, não acha e reenvia com o mesmo número", async () => {
    const { lote } = await novoLote([linha()]);
    sefin.roteiro.emitir.push("timeout");
    await processarFila(d, AMB);
    await vencerEspera();
    await processarFila(d, AMB);
    expect(sefin.chamadas.emitir).toEqual([sefin.chamadas.emitir[0], sefin.chamadas.emitir[0]]);
    const [n] = await d.select().from(notas).where(eq(notas.loteId, lote.id));
    expect(n).toMatchObject({ status: "autorizada", nDps: 1, tentativas: 2 });
  });

  it("E0014 (DPS já virou NFS-e) vai para verificar e é resolvido pela consulta", async () => {
    await novoLote([linha()]);
    sefin.roteiro.emitir.push("ja_existe");
    await processarFila(d, AMB);
    const [n] = await d.select().from(notas);
    expect(n!.status).toBe("autorizada");
    expect(sefin.chamadas.consultarDps).toHaveLength(1);
  });

  it("Sefin inconsistente (E0014, mas a consulta não acha) para depois do limite de tentativas", async () => {
    await novoLote([linha()]);
    sefin.roteiro.emitir.push("ja_existe");
    sefin.roteiro.consultarDps.push(...Array(MAX_TENTATIVAS).fill("nao_existe"));
    await processarFila(d, AMB);
    const [n] = await d.select().from(notas);
    expect(n).toMatchObject({ status: "verificar", proximaTentativaEm: null, tentativas: MAX_TENTATIVAS });
    expect(sefin.chamadas.emitir).toHaveLength(MAX_TENTATIVAS);
  });

  it("função que caiu no meio: lease vencido, a próxima consulta antes de enviar", async () => {
    await novoLote([linha()]);
    await d.update(notas).set({ status: "processando", tentativas: 1, leaseAte: new Date(Date.now() - 1000) });
    await processarFila(d, AMB);
    expect(sefin.chamadas.consultarDps).toHaveLength(1);
    expect((await d.select().from(notas))[0]!.status).toBe("autorizada");
  });

  it("lease ainda válido não é pego por outra chamada", async () => {
    await novoLote([linha()]);
    await d.update(notas).set({ status: "processando", tentativas: 1, leaseAte: new Date(Date.now() + 60_000) });
    expect((await processarFila(d, AMB)).processadas).toBe(0);
  });

  it("quem perdeu o lease não grava o resultado", async () => {
    await novoLote([linha()]);
    sefin.roteiro.antesDeResponder = async () => {
      await d.update(notas).set({ leaseAte: new Date(Date.now() + 999_000) });
    };
    await processarFila(d, AMB);
    expect((await d.select().from(notas))[0]!.status).toBe("processando");
    expect(await d.$count(receber)).toBe(0);
  });

  it("depois de muitas tentativas incertas, para e espera o Reprocessar", async () => {
    const { c, lote } = await novoLote([linha()]);
    await d.update(notas).set({ tentativas: MAX_TENTATIVAS - 1, status: "verificar" });
    sefin.roteiro.consultarDps.push("incerto");
    await processarFila(d, AMB);
    let [n] = await d.select().from(notas);
    expect(n).toMatchObject({ status: "verificar", proximaTentativaEm: null });
    expect((await processarFila(d, AMB)).processadas).toBe(0);

    await c.post(`/api/lotes/${lote.id}/reprocessar`);
    await c.post(`/api/lotes/${lote.id}/processar`);
    [n] = await d.select().from(notas);
    expect(n!.status).toBe("autorizada");
  });

  it("configuração apagada depois do lote: rejeita local, sem chamar a Sefin", async () => {
    const { c, lote } = await novoLote([linha()]);
    await d.update(empresa).set({ pTotTribSn: null });
    await c.post(`/api/lotes/${lote.id}/processar`);
    const [n] = await notasDe(c, lote.id);
    expect(n).toMatchObject({ status: "rejeitada", erro: { origem: "local" } });
    expect(n!.erro!.mensagem).toMatch(/pTotTribSN/);
    expect(sefin.chamadas.emitir).toHaveLength(0);
  });

  it("só processa notas da própria empresa e do ambiente atual", async () => {
    await novoLote([linha()]);
    expect((await processarFila(d, { ambiente: "producao" })).processadas).toBe(0);
    expect((await processarFila(d, { ...AMB, empresaId: randomUUID() })).processadas).toBe(0);
    expect(
      await d.$count(notas, and(eq(notas.status, "fila"), eq(notas.empresaId, empresaId))),
    ).toBe(1);
  });
});

describe("cron", () => {
  it("exige o segredo e processa a fila", async () => {
    await novoLote([linha()]);
    expect((await app.request("http://localhost/api/cron/processar")).status).toBe(401);
    expect((await app.request("http://localhost/api/cron/processar", { headers: { authorization: "Bearer errado" } })).status).toBe(401);
    const r = await app.request("http://localhost/api/cron/processar", { headers: { authorization: "Bearer segredo-de-teste" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ processadas: 1, resultado: { autorizada: 1 } });
  });
});
