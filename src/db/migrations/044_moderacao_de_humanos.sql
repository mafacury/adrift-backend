-- 044 — moderação obrigatória do que é escrito por humanos (21/12/2026)
--
-- Pedido do dono: na Moderação do painel, toda mensagem escrita por uma pessoa
-- (não por bot) aparece destacada e precisa de um veredito dele — Aprovar ou
-- Excluir. "Por enquanto": enquanto a IA está sem crédito, a moderação
-- automática é só a lista de palavras, e quase tudo passa.
--
-- O barco NÃO espera por isso: segue viagem na hora, como sempre (decisão
-- dele). A revisão é depois, e esta coluna só diz se ela já aconteceu.
--
-- Em 21/12/2026 havia 97 mensagens humanas na história e 4 nos últimos 30
-- dias, contra ~27 mil de bots.
--
--   revisada_em — quando recebeu o veredito; NULL = ainda na fila.
--   revisao     — 'aprovada' (ele aprovou) ou 'anterior' (escrita antes de a
--                 fila existir; ver abaixo). Excluir apaga a linha, então não
--                 precisa de estado.
--
-- ADD COLUMN sem IF NOT EXISTS de propósito: se já existir, a migração tem de
-- FALHAR alto, não passar em silêncio com uma coluna diferente desta
-- (ver a 038, que consertou o users.role).
ALTER TABLE boat_messages
  ADD COLUMN revisada_em TIMESTAMPTZ,
  ADD COLUMN revisao     TEXT CHECK (revisao IN ('aprovada', 'anterior'));

-- As antigas não entram na fila: o que tem mais de 30 dias já navegou, foi lido
-- e respondido há muito tempo. Ficam marcadas como 'anterior' — o painel diz
-- isso, em vez de fingir que foram aprovadas. As dos últimos 30 dias (eram 4)
-- ficam na fila.
UPDATE boat_messages bm
   SET revisada_em = NOW(), revisao = 'anterior'
  FROM users u
 WHERE u.id = bm.user_id
   AND u.oauth_provider IS DISTINCT FROM 'bot'
   AND bm.created_at < NOW() - INTERVAL '30 days';
