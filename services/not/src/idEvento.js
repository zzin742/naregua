/**
 * Deriva um UUID determinístico do id do evento + sufixo.
 *
 * Por quê: a coluna notificacao.id_evento é UUID, e um mesmo evento
 * gera duas notificações (cliente e barbearia). Preciso de dois ids
 * distintos, ambos UUID válidos, ambos determinísticos — o mesmo par
 * (evento, sufixo) tem de produzir sempre o mesmo UUID, senão a
 * idempotência quebra: a reentrega criaria "novas" notificações.
 *
 * Mesmo algoritmo do UUID v5 (SHA-1 sobre namespace + nome), sem
 * dependência externa.
 */

import { createHash, randomUUID } from 'node:crypto';

const NAMESPACE = Buffer.from('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'utf8');

export function idEventoDerivado(idEvento, sufixo) {
  // Se não tem o id do evento (corpo veio sem), gera um aleatório:
  // a notificação sai, e a reentrega é protegida porque o consumidor
  // apaga a mensagem só depois de tratar.
  if (!idEvento) return randomUUID();

  const hash = createHash('sha1');
  hash.update(NAMESPACE);
  hash.update(`${idEvento}:${sufixo}`);

  const bytes = hash.digest();          // 20 bytes, uso os 16 primeiros
  bytes[6] = (bytes[6] & 0x0f) | 0x50;  // versão 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80;  // variante RFC 4122

  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}
