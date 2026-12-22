/**
 * O link de doação — "Me paga um café?" (21/12/2026).
 *
 * As doações são a única renda do Adrift. O servidor usa o link no rodapé do
 * e-mail do diário de bordo e na página pública da jornada (/j/:id). O app tem
 * a sua cópia em `mobile/constants/doacao.ts` — trocar o link é trocar os DOIS.
 *
 * VAZIO = o café não aparece. É o estado seguro.
 */
export const LINK_DOACAO = '';

export function temDoacao(): boolean {
  return /^https:\/\/\S+$/.test(LINK_DOACAO);
}
