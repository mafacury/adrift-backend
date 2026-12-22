import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { pool, emTransacao } from '../db/pool.js';
import { processRouting } from '../services/process.js';
import { avisarBanimento } from '../services/enforcement.js';
import { limparCacheDeAjustes } from '../services/ajustes.js';
import { STAGE_CASE_SQL } from '../services/progress.js';
import { novidadesDe, mandarDiario } from '../services/diario.js';
import { avaliarRisco } from '../services/risco.js';
import { traduzirParaPainel } from '../services/translate.js';

// Middleware shared by all admin routes
async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const user = (req as any).user;
  if (!user?.id) return reply.code(401).send({ error: 'unauthorized' });
  if (user.role !== 'admin') return reply.code(403).send({ error: 'forbidden' });
}

/**
 * O texto da caixa "Busca" da moderação, pronto para um ILIKE — ou null.
 *
 * O `#` da frente sai porque o painel mostra o barco como "#AB12C" e é assim
 * que se vai copiar. `%` e `_` são escapados: sem isso, buscar "100%" casaria
 * com tudo.
 */
function padraoDeBusca(q: string | undefined): string | null {
  const t = (q ?? '').trim().replace(/^#/, '');
  if (!t) return null;
  return '%' + t.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

/**
 * Quantas mensagens a régua de risco lê quando o filtro "risco N ou mais"
 * está ligado. A nota é calculada aqui no servidor, não no banco, então
 * filtrar por ela obriga a ler e pontuar antes de paginar. As mais recentes
 * primeiro; o painel avisa quando o teto foi atingido.
 */
const TETO_DO_FILTRO_DE_RISCO = 30000;

/**
 * Mensagem de HUMANO esperando o veredito do administrador (21/12/2026).
 *
 * Pedido dele: tudo que uma pessoa escreve passa por moderação obrigatória
 * "por enquanto" — enquanto a IA está sem crédito e a moderação automática é
 * só a lista de palavras. O barco não espera: segue viagem na hora, e a
 * revisão é depois (decisão dele). Ver a migração 044.
 *
 * Fora da fila: bots, e o que o próprio administrador escreveu (aprovar a
 * própria mensagem seria trabalho inventado).
 *
 * Usa os apelidos `bm` (boat_messages) e `u` (o autor).
 */
const E_HUMANO = `(u.oauth_provider IS DISTINCT FROM 'bot')`;
const A_MODERAR = `(${E_HUMANO} AND bm.revisada_em IS NULL AND u.role IS DISTINCT FROM 'admin')`;

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  // ── POST /admin/diario/teste ───────────────────────────────────────────────
  // Manda o diário de bordo para o PRÓPRIO administrador, com as novidades dos
  // barcos dele nos últimos 7 dias — sem as travas de "sumido há 3 dias" e de
  // "um por semana". É para ver como o e-mail chega antes de ele ir para os
  // outros. Não marca diario_enviado_at.
  app.post('/admin/diario/teste', async (req, reply) => {
    const userId = (req as any).user.id;
    const { rows } = await pool.query(`SELECT id, email, lang FROM users WHERE id = $1`, [userId]);
    const n = await novidadesDe(userId, new Date(Date.now() - 7 * 24 * 3600 * 1000));
    const enviado = await mandarDiario(rows[0], n);
    return reply.send({ enviado, para: rows[0].email, ...n, trecho: !!n.trecho });
  });

  // ── GET /admin/stats ───────────────────────────────────────────────────────
  app.get('/admin/stats', async (_req, reply) => {
    const { rows } = await pool.query(`
      SELECT
        -- Gente. Sem bot e sem conta excluída.
        --
        -- Até 07/09/2026 isto era um COUNT(*) sobre users inteiro, e ali moravam
        -- os 12 bots do motor mais quem já tinha pedido para sair: o painel
        -- dizia 39 usuários quando havia 24 pessoas. Número inflado em 62% é
        -- pior que número nenhum — com nenhum a gente vai olhar o banco; com
        -- este a gente decide errado achando que sabe.
        (SELECT COUNT(*)::int FROM users
           WHERE oauth_provider IS DISTINCT FROM 'bot'
             AND deleted_at IS NULL)                                             AS total_users,
        -- Os dois que saíram da conta acima, contados à parte: o painel mostra
        -- o que está escondendo, em vez de simplesmente esconder.
        (SELECT COUNT(*)::int FROM users WHERE oauth_provider = 'bot')            AS bots,
        (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NOT NULL)            AS deleted_users,
        (SELECT COUNT(*)::int FROM users
           WHERE ban_status = 'banned' AND deleted_at IS NULL)                    AS banned_users,
        (SELECT COUNT(*)::int FROM boats WHERE status = 'active')                 AS active_boats,
        (SELECT COUNT(*)::int FROM boats)                                         AS total_boats,
        (SELECT COUNT(*)::int FROM boat_messages)                                 AS total_messages,
        (SELECT COUNT(*)::int FROM boat_messages
           WHERE created_at > NOW() - INTERVAL '24 hours')                        AS messages_today,
        (SELECT COUNT(*)::int FROM reports)                                       AS total_reports,
        (SELECT COUNT(*)::int FROM users
           WHERE created_at > NOW() - INTERVAL '7 days'
             AND oauth_provider IS DISTINCT FROM 'bot'
             AND deleted_at IS NULL)                                              AS new_users_week
    `);
    return reply.send(rows[0]);
  });

  // ── GET /admin/pendencias ──────────────────────────────────────────────────
  /**
   * O que espera avaliação humana — a fonte do número no ícone do Perfil.
   *
   * Existe porque o painel sabia de tudo e não contava nada. Em 14/09/2026 a
   * moderação recolheu por engano o barco de uma usuária nova, e só se
   * descobriu cinco horas depois, à mão. Nenhuma tela tinha por que acender.
   *
   * Três contas, e cada uma tem algo a FAZER — esta é a régua do aviso no
   * menu, decidida em 18/08: bolinha é para o que acontece menos de uma vez
   * por semana E pede uma ação. Medido em 14/09, isto aconteceu 2 vezes em 87
   * dias de app.
   *
   *   parados     — barco pausado esperando um veredito seu
   *   denuncias   — alguém reportou uma mensagem
   *   recolhidos  — o robô arquivou algo desde a última vez que você abriu a
   *                 tela de Moderação. Não é fila de trabalho: é conferir se
   *                 ele acertou, que é exatamente o que faltou naquele dia.
   *   humanas     — mensagem escrita por uma pessoa e ainda sem o seu Aprovar
   *                 ou Excluir (21/12/2026). Passa na régua: eram 4 em 30
   *                 dias. Só o veredito apaga; abrir a tela não.
   *
   * Barco de vitrine fica de fora: ele é cenário, e nunca foi julgado.
   */
  app.get('/admin/pendencias', async (req, reply) => {
    const adminId = (req as any).user?.id;
    const { rows } = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM boats
           WHERE status = 'paused' AND NOT vitrine)                    AS parados,
         (SELECT COUNT(*)::int FROM reports)                           AS denuncias,
         (SELECT COUNT(*)::int FROM boats b
           WHERE b.archive_reason = 'moderado'
             AND b.archived_at > COALESCE(
                   (SELECT moderacao_vista_em FROM users WHERE id = $1),
                   '-infinity'::timestamptz))                          AS recolhidos,
         (SELECT COUNT(*)::int FROM boat_messages bm
            JOIN users u ON u.id = bm.user_id
           WHERE ${A_MODERAR})                                         AS humanas`,
      [adminId],
    );
    const r = rows[0];
    return reply.send({ ...r, total: r.parados + r.denuncias + r.recolhidos + r.humanas });
  });

  // ── POST /admin/moderacao/vista ────────────────────────────────────────────
  /**
   * "Já olhei até aqui" — chamado quando o admin ABRE a tela de Moderação.
   *
   * Mesmo desenho do `ack` das conquistas: quem apaga o aviso é o ato de
   * olhar, não um botão de "marcar como lido". Botão desse tipo é trabalho
   * inventado — se a pessoa está na tela, ela já viu.
   */
  app.post('/admin/moderacao/vista', async (req, reply) => {
    const adminId = (req as any).user?.id;
    await pool.query(
      `UPDATE users SET moderacao_vista_em = NOW() WHERE id = $1`, [adminId],
    );
    return reply.send({ status: 'ok' });
  });

  // ── GET /admin/users ───────────────────────────────────────────────────────
  app.get<{ Querystring: { page?: string; limit?: string; search?: string; status?: string; incluir_apagadas?: string } }>(
    '/admin/users',
    async (req, reply) => {
      const page   = Math.max(1, parseInt(req.query.page  ?? '1', 10));
      const limit  = Math.min(50, parseInt(req.query.limit ?? '20', 10));
      const offset = (page - 1) * limit;
      const search = req.query.search ?? null;
      const status = req.query.status ?? null;
      // Escondidas por padrão. Não apagadas da consulta: o rastro de quem saiu
      // ainda responde "o que aconteceu antes de a pessoa ir embora", e essa é
      // justamente a pergunta que se faz depois que ela vai.
      const comApagadas = req.query.incluir_apagadas === '1';

      const { rows } = await pool.query(
        `SELECT
           u.id, u.email, u.country_code, u.reputation_score,
           u.ban_status, u.role, u.created_at, u.last_active_at,
           u.email_verified, u.deleted_at,
           (SELECT COUNT(*)::int FROM boats WHERE creator_user_id = u.id) AS boat_count,
           -- Participação: quantos barcos ATRACARAM no porto desta pessoa, e
           -- em quantos ela mexeu. Na tela viram "12/4".
           --
           -- chegaram exclui o que ainda está navegando: uma linha da fila
           -- nasce no instante da partida e só atraca em arrives_at, horas
           -- depois. Contá-la antes disso seria cobrar da pessoa um barco que
           -- ela não teve como ver, e faria toda conta nova parecer relapsa.
           --
           -- respondeu é o status 'delivered', gravado pela rota do hop quando
           -- o barco segue adiante. Inclui quem mandou sem escrever nada: a
           -- mensagem é opcional, e empurrar o barco já é participar. Fora
           -- ficam 'skipped' (deixou passar de propósito) e 'expired' (ignorou
           -- até o prazo) — as duas coisas que esta conta existe para expor.
           (SELECT COUNT(*)::int FROM receiver_queue rq
             WHERE rq.user_id = u.id
               AND (rq.status <> 'pending' OR rq.arrives_at <= NOW()))      AS chegaram,
           (SELECT COUNT(*)::int FROM receiver_queue rq
             WHERE rq.user_id = u.id AND rq.status = 'delivered')           AS respondeu
         FROM users u
         WHERE ($1::text IS NULL OR u.email ILIKE '%' || $1 || '%')
           AND ($2::text IS NULL OR u.ban_status = $2)
           AND ($5::bool OR u.deleted_at IS NULL)
         ORDER BY u.created_at DESC
         LIMIT $3 OFFSET $4`,
        [search, status, limit, offset, comApagadas],
      );

      const { rows: cnt } = await pool.query(
        `SELECT COUNT(*)::int AS total FROM users
         WHERE ($1::text IS NULL OR email ILIKE '%' || $1 || '%')
           AND ($2::text IS NULL OR ban_status = $2)
           AND ($3::bool OR deleted_at IS NULL)`,
        [search, status, comApagadas],
      );

      return reply.send({ users: rows, total: cnt[0].total, page, limit });
    },
  );

  // ── PATCH /admin/users/:id ─────────────────────────────────────────────────
  app.patch<{
    Params: { id: string };
    Body: { ban_status?: string; role?: string; email_verified?: boolean };
  }>(
    '/admin/users/:id',
    async (req, reply) => {
      const { id } = req.params;
      const { ban_status, role, email_verified } = req.body ?? {};

      /**
       * Conta excluída não recebe mais nenhuma ação.
       *
       * Advertir, banir ou promover quem já pediu para sair não faz sentido em
       * nenhuma leitura: a pessoa não volta, e a conta só existe como registro.
       * Banir alguém que se foi é, além de inútil, o tipo de dado errado que
       * depois vira estatística.
       *
       * A trava mora AQUI, e não só na tela. Até 07/09/2026 não existia em
       * lugar nenhum: os botões apareciam para conta apagada e o servidor
       * obedecia. Esconder o botão não impede a chamada — quem tem o painel
       * aberto numa aba antiga continua mandando.
       */
      const { rows: alvo } = await pool.query(
        'SELECT deleted_at FROM users WHERE id = $1', [id],
      );
      if (!alvo.length) return reply.code(404).send({ error: 'usuário não encontrado' });
      if (alvo[0].deleted_at) {
        return reply.code(409).send({
          error: 'conta_excluida',
          message: 'Esta conta foi excluída. Não há mais ação administrativa possível sobre ela.',
        });
      }

      /**
       * Liberar à mão quem não conseguiu confirmar o e-mail.
       *
       * A verificação é uma porta, e toda porta prende alguém: e-mail que caiu
       * no spam, endereço digitado errado, provedor corporativo que engole
       * mensagem. Sem esta saída, a única alternativa seria mexer no banco na
       * mão — e quem está divulgando o app não pode depender disso para
       * destravar um usuário.
       *
       * Só libera, nunca tranca de volta: `false` aqui seria trancar alguém que
       * já entrou, e não há motivo administrativo para isso.
       */
      if (email_verified === true) {
        await pool.query(
          'UPDATE users SET email_verified = TRUE WHERE id = $1', [id],
        );
        console.log(`[admin] usuário ${id} liberado à mão (e-mail dado por confirmado)`);
      }

      if (ban_status) {
        if (!['active','warned','banned'].includes(ban_status))
          return reply.code(400).send({ error: 'ban_status inválido' });
        // Lê o estado anterior ANTES de gravar: só avisa quem ACABOU de ser
        // banido. Sem isto, salvar a mesma tela duas vezes manda o aviso de
        // novo — e este e-mail diz "você tem 30 dias a partir de hoje", então
        // repetir não é só chato, é errado.
        const { rows: antes } = await pool.query(
          'SELECT ban_status FROM users WHERE id = $1', [id],
        );
        await pool.query('UPDATE users SET ban_status = $1 WHERE id = $2', [ban_status, id]);
        if (ban_status === 'banned' && antes[0]?.ban_status !== 'banned') {
          // Barco de conta banida sai do mar — igual ao banimento automático
          // (services/enforcement.ts). Até 09/09/2026 só o automático fazia
          // isto: banir pela tela bloqueava a conta e deixava os barcos dela
          // navegando de estranho em estranho, que é justamente o que se quer
          // parar quando se bane alguém à mão.
          //
          // Esta é uma das poucas exclusões que PODEM ser permanentes: a regra
          // do projeto é que exclusão por evento recorrente precisa de prazo,
          // e banimento não é recorrente — é único e definitivo. Ver a memória
          // "o oceano que só encolhia".
          const { rowCount } = await pool.query(
            `UPDATE boats
                SET status = 'archived', archived_at = NOW(),
                    archive_reason = 'autor banido'
              WHERE creator_user_id = $1 AND status = 'active'`,
            [id],
          );
          console.log(`[admin] usuário ${id} banido à mão — ${rowCount ?? 0} barco(s) arquivado(s)`);
          void avisarBanimento(id);
        }
      }
      if (role) {
        if (!['user','admin'].includes(role))
          return reply.code(400).send({ error: 'role inválido' });
        await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
      }

      return reply.send({ status: 'ok' });
    },
  );

  // ── DELETE /admin/users/:id ────────────────────────────────────────────────
  /**
   * Excluir em definitivo — o ✕ do painel, para limpar contas de teste.
   *
   * Não é a exclusão que a PESSOA pede (`excluirConta`, que anonimiza e deixa
   * as mensagens nos barcos, como o Termo promete). Aqui a linha sai, e a
   * cascata leva junto tudo o que pendura nela: os barcos da conta, as
   * mensagens que ela deixou em barcos alheios, a fila, os presentes.
   *
   * Esta rota existia desde o começo sem trava nenhuma, com a dica do painel
   * dizendo "anonimiza a conta" — dizia uma coisa e fazia outra. As travas:
   *   - a si mesmo: o admin se apagaria no meio da sessão;
   *   - admin: ninguém tira outro admin por um toque;
   *   - bot: é porto do oceano de reserva; some e `ensureBots` recria no
   *     próximo arranque com outro id, deixando fila e pulos órfãos;
   *   - vitrine: é o que o visitante sem conta vê.
   *
   * E o que a cascata não sabe: o barco de OUTRA pessoa em que esta conta
   * escreveu perde mensagens, e o estágio dele é contagem de mensagens. Sem
   * recalcular, um barco ficaria Veleiro com 9 mensagens.
   */
  app.delete<{ Params: { id: string } }>(
    '/admin/users/:id',
    async (req, reply) => {
      const { id } = req.params;
      const eu = (req as any).user.id as string;

      const { rows: alvo } = await pool.query(
        `SELECT u.email, u.role, u.oauth_provider,
                EXISTS (SELECT 1 FROM boats b WHERE b.creator_user_id = u.id AND b.vitrine) AS vitrine
           FROM users u WHERE u.id = $1`,
        [id],
      );
      if (!alvo.length) return reply.code(404).send({ error: 'usuário não encontrado' });

      const recusa = (motivo: string) =>
        reply.code(409).send({ error: 'nao_pode_excluir', message: motivo });
      if (id === eu)                          return recusa('Você não pode excluir a própria conta por aqui.');
      if (alvo[0].role === 'admin')           return recusa('Conta de administrador não é excluída pelo painel.');
      if (alvo[0].oauth_provider === 'bot')   return recusa('Bots não são excluídos por aqui.');
      if (alvo[0].vitrine)                    return recusa('Esta é a conta da vitrine — sem ela, o visitante não vê barco nenhum.');

      await emTransacao(async (c) => {
        // barcos de outras pessoas por onde esta conta passou escrevendo
        const { rows: alheios } = await c.query(
          `SELECT DISTINCT m.boat_id
             FROM boat_messages m
             JOIN boats b ON b.id = m.boat_id
            WHERE m.user_id = $1 AND b.creator_user_id <> $1`,
          [id],
        );

        await c.query('DELETE FROM users WHERE id = $1', [id]);

        for (const { boat_id } of alheios) {
          await c.query(
            `UPDATE boats SET stage = ${STAGE_CASE_SQL} WHERE id = $1`,
            [boat_id],
          );
        }
      });

      console.log(`[admin] ${eu} excluiu em definitivo ${alvo[0].email} (${id})`);
      return reply.send({ status: 'ok' });
    },
  );

  // ── GET /admin/moderacao/recolhidos ────────────────────────────────────────
  /**
   * O que o robô recolheu, e por quê — a tela para onde o aviso aponta.
   *
   * Sem esta lista o número do menu seria cruel: diria "há 3 coisas para
   * avaliar" e jogaria a pessoa numa lista de TODOS os barcos, ordenada por
   * data, onde os três estariam escondidos no meio. Aviso que não leva a lugar
   * nenhum é pior que aviso nenhum.
   *
   * O campo que importa aqui é o `motivo`: é a frase que a IA escreveu ao
   * recusar. Foi lendo uma dessas — "exact duplicate of the previous message",
   * num barco que só tinha uma mensagem — que se descobriu, em 14/09/2026, que
   * a moderação estava vendo a própria mensagem no histórico e recusando gente
   * inocente. Sem o motivo à vista, aquilo teria continuado.
   *
   * `novo` marca o que chegou depois da última visita: é o que o número contou.
   * Os antigos continuam na lista, apagados, porque "o que o robô andou
   * fazendo" é uma pergunta que não começa na sua última visita.
   */
  app.get<{ Querystring: { limit?: string } }>(
    '/admin/moderacao/recolhidos',
    async (req, reply) => {
      const adminId = (req as any).user?.id;
      const limit = Math.min(50, parseInt(req.query.limit ?? '20', 10));

      const { rows } = await pool.query(
        `SELECT
           b.id, b.created_at, b.archived_at,
           u.email AS creator_email, u.country_code,
           (u.oauth_provider = 'bot') AS e_bot,
           (SELECT content FROM boat_messages WHERE boat_id = b.id
             ORDER BY created_at ASC LIMIT 1)                     AS mensagem,
           ml.detail AS motivo,
           ml.layer  AS camada,
           (b.archived_at > COALESCE(
              (SELECT moderacao_vista_em FROM users WHERE id = $1),
              '-infinity'::timestamptz))                          AS novo
         FROM boats b
         JOIN users u ON u.id = b.creator_user_id
         LEFT JOIN LATERAL (
           SELECT detail, layer FROM moderation_log
            WHERE boat_id = b.id AND verdict = 'rejected'
            ORDER BY created_at DESC LIMIT 1
         ) ml ON TRUE
         WHERE b.archive_reason = 'moderado'
         ORDER BY b.archived_at DESC
         LIMIT $2`,
        [adminId, limit],
      );
      return reply.send({ recolhidos: rows });
    },
  );

  // ── POST /admin/moderacao/devolver/:id ─────────────────────────────────────
  /**
   * "O robô errou" — devolve ao mar um barco recolhido injustamente.
   *
   * O botão "Ativar" da lista de barcos não serve aqui, e é uma armadilha:
   * ele muda o status e para por aí. O barco volta a existir e fica boiando
   * para sempre, porque quem o empurra adiante é o roteamento, e o roteamento
   * não roda sozinho para barco antigo — a varredura de resgate só olha barcos
   * SEM veredito, e este tem um.
   *
   * Então são três atos, e é preciso os três: apagar o julgamento errado,
   * desarquivar, e mandar navegar. Foi exatamente isto, na mão e por consulta
   * direta ao banco, que devolveu ao mar o barco da usuária nova em
   * 14/09/2026. Não é trabalho para se repetir à mão.
   *
   * O roteamento fica FORA da transação, depois do commit: ele conversa com
   * outras tabelas e pode demorar, e nada abaixo do commit pode desfazer o que
   * já foi confirmado.
   */
  app.post<{ Params: { id: string } }>(
    '/admin/moderacao/devolver/:id',
    async (req, reply) => {
      const { id } = req.params;

      const dono = await emTransacao(async (c) => {
        const { rows } = await c.query(
          `UPDATE boats
              SET status = 'active', archived_at = NULL, archive_reason = NULL
            WHERE id = $1 AND archive_reason = 'moderado'
            RETURNING creator_user_id`,
          [id],
        );
        if (!rows.length) return null;
        await c.query(`DELETE FROM moderation_log WHERE boat_id = $1`, [id]);
        return rows[0].creator_user_id as string;
      });

      if (!dono) {
        return reply.code(404).send({
          error: 'nao_encontrado',
          message: 'Este barco não está recolhido pela moderação.',
        });
      }

      void processRouting({ boatId: id, fromUserId: dono });
      return reply.send({ status: 'ok', message: 'Barco devolvido ao mar.' });
    },
  );

  // ── GET /admin/boats ───────────────────────────────────────────────────────
  app.get<{ Querystring: { page?: string; limit?: string; status?: string; search?: string; q?: string } }>(
    '/admin/boats',
    async (req, reply) => {
      const page   = Math.max(1, parseInt(req.query.page  ?? '1', 10));
      const limit  = Math.min(50, parseInt(req.query.limit ?? '20', 10));
      const offset = (page - 1) * limit;
      const status = req.query.status ?? null;
      const search = req.query.search ?? null;   // busca por e-mail do criador
      // a Busca da moderação: e-mail, código do barco ou texto de qualquer
      // mensagem dele
      const q = padraoDeBusca(req.query.q);

      const { rows } = await pool.query(
        `SELECT
           b.id, b.status, b.stage, b.unique_countries, b.created_at, b.last_hop_at,
           u.email AS creator_email,
           (u.oauth_provider IS DISTINCT FROM 'bot') AS e_humano,
           (SELECT COUNT(*)::int FROM boat_messages WHERE boat_id = b.id) AS message_count,
           (SELECT COUNT(*)::int FROM boat_hops    WHERE boat_id = b.id) AS hop_count,
           LEFT(
             (SELECT content FROM boat_messages WHERE boat_id = b.id
              ORDER BY created_at ASC LIMIT 1), 80
           ) AS initial_message
         FROM boats b
         JOIN users u ON u.id = b.creator_user_id
         WHERE ($1::text IS NULL OR b.status = $1)
           AND ($4::text IS NULL OR u.email ILIKE '%' || $4 || '%')
           AND ($5::text IS NULL OR u.email ILIKE $5 OR b.id::text ILIKE $5
                OR EXISTS (SELECT 1 FROM boat_messages WHERE boat_id = b.id AND content ILIKE $5))
         ORDER BY b.created_at DESC
         LIMIT $2 OFFSET $3`,
        [status, limit, offset, search, q],
      );

      const { rows: cnt } = await pool.query(
        `SELECT COUNT(*)::int AS total
         FROM boats b JOIN users u ON u.id = b.creator_user_id
         WHERE ($1::text IS NULL OR b.status = $1)
           AND ($2::text IS NULL OR u.email ILIKE '%' || $2 || '%')
           AND ($3::text IS NULL OR u.email ILIKE $3 OR b.id::text ILIKE $3
                OR EXISTS (SELECT 1 FROM boat_messages WHERE boat_id = b.id AND content ILIKE $3))`,
        [status, search, q],
      );

      return reply.send({ boats: rows, total: cnt[0].total, page, limit });
    },
  );

  // ── PATCH /admin/boats/:id ─────────────────────────────────────────────────
  app.patch<{ Params: { id: string }; Body: { status: string } }>(
    '/admin/boats/:id',
    async (req, reply) => {
      const { status } = req.body ?? {};
      if (!['active','paused','archived'].includes(status))
        return reply.code(400).send({ error: 'status inválido' });
      await pool.query('UPDATE boats SET status = $1 WHERE id = $2', [status, req.params.id]);

      // Liberar um barco aqui não era liberar de verdade, e o sintoma era mudo:
      // o barco ficava 'active' e parado para sempre.
      //
      // Duas coisas faltavam. A varredura que resgata barco encalhado
      // (sweepStrandedBoats) exige um veredito 'approved' no log — de propósito,
      // para não soltar ao mar o que nunca foi julgado. Mudar o status não
      // escrevia veredito nenhum, então o barco liberado por um humano nunca
      // atendia à condição. E ninguém o roteava na hora.
      //
      // Agora a decisão do administrador vira veredito (camada 0 = pessoa, não
      // máquina), e o barco parte imediatamente em vez de esperar a varredura.
      if (status === 'active') {
        await pool.query(
          `INSERT INTO moderation_log (boat_id, message_id, verdict, layer, detail, user_id)
           SELECT b.id,
                  (SELECT id FROM boat_messages WHERE boat_id = b.id ORDER BY created_at LIMIT 1),
                  'approved', 0, 'liberado pelo administrador', b.creator_user_id
             FROM boats b WHERE b.id = $1`,
          [req.params.id],
        );
        void processRouting({ boatId: req.params.id, fromUserId: null });
      }

      return reply.send({ status: 'ok' });
    },
  );

  // ── DELETE /admin/boats/:id ────────────────────────────────────────────────
  app.delete<{ Params: { id: string } }>(
    '/admin/boats/:id',
    async (req, reply) => {
      await pool.query('DELETE FROM boats WHERE id = $1', [req.params.id]);
      return reply.send({ status: 'ok' });
    },
  );

  // ── GET /admin/messages ────────────────────────────────────────────────────
  // `q`     — Busca: texto da mensagem, e-mail do autor ou código do barco.
  // `risco` — só as de nota N ou mais (1 a 5, ver services/risco.ts).
  //
  // `quem`  — 'humanos' (só o que uma pessoa escreveu) ou 'pendentes' (humanas
  //           ainda sem veredito — a fila da moderação obrigatória).
  //
  // Toda mensagem volta com `risco` (a nota) e `sinais` (o que a acendeu), e
  // com `e_humano`, `a_moderar` e `revisao` para o painel destacá-la.
  // `pendentes` é o tamanho da fila, para o rótulo da aba.
  app.get<{ Querystring: { page?: string; limit?: string; q?: string; risco?: string; quem?: string } }>(
    '/admin/messages',
    async (req, reply) => {
      const page   = Math.max(1, parseInt(req.query.page  ?? '1', 10));
      const limit  = Math.min(50, parseInt(req.query.limit ?? '20', 10));
      const offset = (page - 1) * limit;
      const q      = padraoDeBusca(req.query.q);
      const minimo = Math.min(5, Math.max(1, parseInt(req.query.risco ?? '1', 10) || 1));
      // lista fechada: nada do que vem na URL entra no SQL
      const QUEM = req.query.quem === 'pendentes' ? ` AND ${A_MODERAR}`
                 : req.query.quem === 'humanos'   ? ` AND ${E_HUMANO}`
                 : '';

      const { rows: fila } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM boat_messages bm
           JOIN users u ON u.id = bm.user_id WHERE ${A_MODERAR}`,
      );
      const pendentes = fila[0].n;

      const ONDE = `($1::text IS NULL OR bm.content ILIKE $1 OR u.email ILIKE $1 OR b.id::text ILIKE $1)${QUEM}`;
      const SELECT = `
        SELECT
           bm.id, bm.content, bm.country_code, bm.created_at,
           b.id AS boat_id, b.stage,
           u.email AS author_email,
           (SELECT COUNT(*)::int FROM reports WHERE message_id = bm.id) AS report_count,
           ${E_HUMANO}  AS e_humano,
           ${A_MODERAR} AS a_moderar,
           (u.role = 'admin') AS e_admin,
           bm.revisao, bm.revisada_em
         FROM boat_messages bm
         JOIN boats b ON b.id = bm.boat_id
         JOIN users u ON u.id = bm.user_id
         WHERE ${ONDE}
         ORDER BY bm.created_at DESC`;
      const comNota = (r: any) => {
        const { nivel, sinais } = avaliarRisco(r.content);
        return { ...r, risco: nivel, sinais };
      };

      // Sem filtro de risco: paginação no banco, como sempre foi.
      if (minimo <= 1) {
        const { rows } = await pool.query(`${SELECT} LIMIT $2 OFFSET $3`, [q, limit, offset]);
        const { rows: cnt } = await pool.query(
          `SELECT COUNT(*)::int AS total
             FROM boat_messages bm
             JOIN boats b ON b.id = bm.boat_id
             JOIN users u ON u.id = bm.user_id
            WHERE ${ONDE}`,
          [q],
        );
        return reply.send({ messages: rows.map(comNota), total: cnt[0].total, page, limit, pendentes });
      }

      // Com filtro: a nota não existe no banco, então lê só id e texto das
      // mais recentes (leve), pontua todas, e busca o resto — e-mail, barco,
      // denúncias — apenas das 15 que vão aparecer na página.
      const { rows: textos } = await pool.query(
        `SELECT bm.id, bm.content
           FROM boat_messages bm
           JOIN boats b ON b.id = bm.boat_id
           JOIN users u ON u.id = bm.user_id
          WHERE ${ONDE}
          ORDER BY bm.created_at DESC
          LIMIT $2`,
        [q, TETO_DO_FILTRO_DE_RISCO],
      );
      const ids = textos
        .filter((r: any) => avaliarRisco(r.content).nivel >= minimo)
        .map((r: any) => r.id);
      const daPagina = ids.slice(offset, offset + limit);
      const { rows } = daPagina.length
        ? await pool.query(
            SELECT.replace(`WHERE ${ONDE}`, 'WHERE bm.id = ANY($1::uuid[])'),
            [daPagina],
          )
        : { rows: [] };
      return reply.send({
        messages: rows.map(comNota),
        total: ids.length,
        page, limit, pendentes,
        lidas: textos.length,
        teto: textos.length >= TETO_DO_FILTRO_DE_RISCO,
      });
    },
  );

  // ── POST /admin/messages/:id/aprovar ───────────────────────────────────────
  // O "Aprovar" da moderação obrigatória: tira a mensagem humana da fila. Ela
  // já estava navegando — aprovar não muda nada para quem lê, só registra que
  // alguém leu. O outro veredito é o DELETE abaixo.
  app.post<{ Params: { id: string } }>(
    '/admin/messages/:id/aprovar',
    async (req, reply) => {
      const { rowCount } = await pool.query(
        `UPDATE boat_messages SET revisada_em = NOW(), revisao = 'aprovada' WHERE id = $1`,
        [req.params.id],
      );
      if (!rowCount) return reply.code(404).send({ error: 'mensagem não encontrada' });
      return reply.send({ status: 'ok' });
    },
  );

  // ── POST /admin/traduzir ───────────────────────────────────────────────────
  // O original e a tradução para o português, lado a lado, em tudo que um
  // humano escreveu (21/12/2026). O painel manda os textos que está mostrando;
  // a IA traduz quando há crédito, e senão as redes gratuitas de
  // services/translate.ts. O que já foi traduzido uma vez sai do dicionário.
  app.post<{ Body: { textos?: unknown } }>(
    '/admin/traduzir',
    async (req, reply) => {
      const brutos = Array.isArray(req.body?.textos) ? req.body.textos : [];
      // Teto de uma página cheia. Só admin chega aqui, mas um pedido errado
      // não deve virar uma conta grande.
      const textos = brutos
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.slice(0, 2000))
        .slice(0, 60);
      const traducoes = await traduzirParaPainel(textos);
      return reply.send({ traducoes });
    },
  );

  // ── DELETE /admin/messages/:id ─────────────────────────────────────────────
  app.delete<{ Params: { id: string } }>(
    '/admin/messages/:id',
    async (req, reply) => {
      await pool.query('DELETE FROM boat_messages WHERE id = $1', [req.params.id]);
      return reply.send({ status: 'ok' });
    },
  );

  // ── GET /admin/reports ─────────────────────────────────────────────────────
  app.get<{ Querystring: { page?: string; limit?: string; q?: string } }>(
    '/admin/reports',
    async (req, reply) => {
      const page   = Math.max(1, parseInt(req.query.page  ?? '1', 10));
      const limit  = Math.min(50, parseInt(req.query.limit ?? '20', 10));
      const offset = (page - 1) * limit;
      // Busca: texto denunciado, e-mail de quem denunciou ou de quem escreveu,
      // código do barco
      const q      = padraoDeBusca(req.query.q);
      const ONDE   = `($1::text IS NULL OR bm.content ILIKE $1 OR ru.email ILIKE $1
                       OR mu.email ILIKE $1 OR b.id::text ILIKE $1)`;

      const { rows } = await pool.query(
        `SELECT
           r.id, r.created_at,
           bm.id AS message_id, bm.content AS message_content, bm.country_code,
           ru.email AS reporter_email,
           mu.email AS author_email,
           (mu.oauth_provider IS DISTINCT FROM 'bot') AS e_humano,
           b.id AS boat_id, b.stage
         FROM reports r
         JOIN boat_messages bm ON bm.id = r.message_id
         JOIN users ru ON ru.id = r.reporter_user_id
         JOIN users mu ON mu.id = bm.user_id
         JOIN boats b  ON b.id  = bm.boat_id
         WHERE ${ONDE}
         ORDER BY r.created_at DESC
         LIMIT $2 OFFSET $3`,
        [q, limit, offset],
      );

      const { rows: cnt } = await pool.query(
        `SELECT COUNT(*)::int AS total
           FROM reports r
           JOIN boat_messages bm ON bm.id = r.message_id
           JOIN users ru ON ru.id = r.reporter_user_id
           JOIN users mu ON mu.id = bm.user_id
           JOIN boats b  ON b.id  = bm.boat_id
          WHERE ${ONDE}`,
        [q],
      );

      const comNota = rows.map((r: any) => {
        const { nivel, sinais } = avaliarRisco(r.message_content);
        return { ...r, risco: nivel, sinais };
      });
      return reply.send({ reports: comNota, total: cnt[0].total, page, limit });
    },
  );

  // ── DELETE /admin/reports/:id  (descarta o report sem deletar a mensagem) ───
  app.delete<{ Params: { id: string } }>(
    '/admin/reports/:id',
    async (req, reply) => {
      await pool.query('DELETE FROM reports WHERE id = $1', [req.params.id]);
      return reply.send({ status: 'ok' });
    },
  );

  // ── GET /admin/settings ────────────────────────────────────────────────────
  app.get('/admin/settings', async (_req, reply) => {
    const { rows } = await pool.query(
      'SELECT key, value, label, kind, help, updated_at FROM system_settings ORDER BY kind, key',
    );
    return reply.send({ settings: rows });
  });

  // ── PATCH /admin/settings ──────────────────────────────────────────────────
  app.patch<{ Body: { key: string; value: string } }>(
    '/admin/settings',
    async (req, reply) => {
      const { key, value } = req.body ?? {};
      if (!key || value === undefined)
        return reply.code(400).send({ error: 'key e value são obrigatórios' });

      const { rows } = await pool.query(
        `UPDATE system_settings SET value = $1, updated_at = NOW()
         WHERE key = $2 RETURNING key, value, label, kind, help, updated_at`,
        [value, key],
      );
      if (!rows.length) return reply.code(404).send({ error: 'configuração não encontrada' });

      // O roteamento guarda estes valores em cache para não consultar o banco
      // a cada barco. Sem esta linha, girar um botão no painel só teria efeito
      // um minuto depois — e quem gira ia girar de novo achando que não pegou.
      limparCacheDeAjustes();

      return reply.send({ setting: rows[0] });
    },
  );

  // ── GET /admin/fila ────────────────────────────────────────────────────────
  /**
   * O histórico da fila de uma pessoa — o que chegou, o que virou de cada um.
   *
   * Existe por causa de um barco que atracou, mandou a notificação e sumiu uma
   * hora depois, sem aviso de perda e sem a faixa de "barco passou". Os três
   * sintomas juntos são de uma causa só, e nenhum caminho do código explicava:
   * a resposta estava no dado, e não havia como olhar o dado.
   *
   * `status` conta a história inteira:
   *   pending    ainda com a pessoa
   *   delivered  respondeu (ou o bot respondeu, se for bot)
   *   skipped    deixou passar
   *   expired    venceu o prazo
   *   (some)     a linha não existe mais — barco apagado leva a fila junto
   */
  app.get<{ Querystring: { email?: string; limite?: string } }>(
    '/admin/fila',
    async (req, reply) => {
      const email = (req.query.email ?? '').trim().toLowerCase();
      if (!email) return reply.code(400).send({ error: 'informe ?email=' });

      const limite = Math.min(100, parseInt(req.query.limite ?? '30', 10));

      const { rows: quem } = await pool.query(
        `SELECT id, email, country_code, lang, ban_status, receiving_paused,
                last_active_at, created_at
           FROM users WHERE LOWER(email) = $1`,
        [email],
      );
      if (!quem.length) return reply.code(404).send({ error: 'usuário não encontrado' });

      const { rows: fila } = await pool.query(
        `SELECT rq.id, rq.boat_id, rq.status,
                rq.queued_at, rq.arrives_at, rq.expires_at,
                rq.avisado_chegada_at, rq.avisado_prazo_at, rq.avisado_perda_at,
                b.status AS boat_status, b.archive_reason, b.stage,
                (SELECT COUNT(*)::int FROM boat_messages m WHERE m.boat_id = rq.boat_id) AS mensagens
           FROM receiver_queue rq
           LEFT JOIN boats b ON b.id = rq.boat_id
          WHERE rq.user_id = $1
          ORDER BY rq.queued_at DESC
          LIMIT $2`,
        [quem[0].id, limite],
      );

      return reply.send({ usuario: quem[0], fila });
    },
  );

  // ── GET /admin/rastro ──────────────────────────────────────────────────────
  /**
   * O que uma pessoa fez, e o que o servidor respondeu.
   *
   * Irmã do /admin/fila acima, e pela mesma razão: quando alguém relata um
   * problema, a pergunta é sempre "o que aconteceu com ESTA conta ontem à
   * noite", e ler o código não responde isso. O /admin/fila responde para
   * barcos; este responde para tudo.
   *
   * Sem `?email=`, mostra as falhas recentes do app inteiro — que é a outra
   * pergunta útil: "o que está quebrando agora, e para quantas pessoas".
   *
   * Só entra escrita (o que muda estado) e falha (o que a pessoa viu dar
   * errado). GET que deu certo não é registrado — ver services/rastro.ts.
   */
  app.get<{ Querystring: { email?: string; limite?: string; so_erros?: string } }>(
    '/admin/rastro',
    async (req, reply) => {
      const email = (req.query.email ?? '').trim().toLowerCase();
      const limite = Math.min(200, parseInt(req.query.limite ?? '60', 10));
      const soErros = req.query.so_erros === '1';

      if (!email) {
        // Sem conta: o painel de saúde. As falhas de todo mundo, mais recentes
        // primeiro, com o e-mail de quem bateu — para dizer se é um problema
        // de uma pessoa ou de todas.
        const { rows } = await pool.query(
          `SELECT r.at, r.method, r.path, r.status, r.ms, r.erro, r.req_id,
                  u.email
             FROM request_log r
             LEFT JOIN users u ON u.id = r.user_id
            WHERE r.status >= 400
            ORDER BY r.at DESC
            LIMIT $1`,
          [limite],
        );
        // O resumo é o que se lê primeiro: mesma rota falhando 40 vezes é
        // outra história de 40 rotas falhando uma vez cada.
        const { rows: resumo } = await pool.query(
          `SELECT path, status, erro, COUNT(*)::int AS vezes,
                  COUNT(DISTINCT user_id)::int AS pessoas,
                  MAX(at) AS ultima
             FROM request_log
            WHERE status >= 400 AND at > NOW() - INTERVAL '24 hours'
            GROUP BY path, status, erro
            ORDER BY vezes DESC
            LIMIT 20`,
        );
        return reply.send({ escopo: 'falhas recentes', resumo, linhas: rows });
      }

      const { rows: quem } = await pool.query(
        `SELECT id, email, country_code, lang, ban_status, receiving_paused,
                deleted_at, last_active_at, created_at
           FROM users WHERE LOWER(email) = $1`,
        [email],
      );
      if (!quem.length) return reply.code(404).send({ error: 'usuário não encontrado' });

      const { rows } = await pool.query(
        `SELECT at, method, path, status, ms, erro, req_id
           FROM request_log
          WHERE user_id = $1
            AND ($2::bool = false OR status >= 400)
          ORDER BY at DESC
          LIMIT $3`,
        [quem[0].id, soErros, limite],
      );

      return reply.send({ usuario: quem[0], linhas: rows });
    },
  );

  // ── GET /admin/countries ───────────────────────────────────────────────────
  // Lista dos 195 países participantes (barcos só "carimbam" países ativos)
  app.get('/admin/countries', async (_req, reply) => {
    const { rows } = await pool.query(
      `SELECT code, name_pt, name_en, active FROM countries ORDER BY name_pt`,
    );
    return reply.send({ countries: rows });
  });

  // ── PATCH /admin/countries/:code ───────────────────────────────────────────
  app.patch<{ Params: { code: string }; Body: { active: boolean } }>(
    '/admin/countries/:code',
    { schema: { body: { type: 'object', required: ['active'], properties: {
      active: { type: 'boolean' },
    } } } },
    async (req, reply) => {
      const { rowCount } = await pool.query(
        `UPDATE countries SET active = $1 WHERE code = $2`,
        [req.body.active, req.params.code.toUpperCase()],
      );
      if (!rowCount) return reply.code(404).send({ error: 'país não encontrado' });
      return reply.send({ status: 'ok' });
    },
  );

  // ── GET /admin/boats/:id ───────────────────────────────────────────────────
  // Caminho completo (lista de pulos) + mensagens do barco
  app.get<{ Params: { id: string } }>(
    '/admin/boats/:id',
    async (req, reply) => {
      const { rows: boatRows } = await pool.query(
        `SELECT b.id, b.status, b.stage, b.unique_countries, b.created_at,
                b.last_hop_at, u.email AS creator_email
         FROM boats b JOIN users u ON u.id = b.creator_user_id
         WHERE b.id = $1`,
        [req.params.id],
      );
      if (!boatRows.length) return reply.code(404).send({ error: 'barco não encontrado' });

      const { rows: hops } = await pool.query(
        `SELECT
           h.id, h.country_code, h.hopped_at,
           c.name_pt   AS country_name,
           bm.content  AS message,
           mu.email    AS author_email
         FROM boat_hops h
         LEFT JOIN countries     c  ON c.code = h.country_code
         LEFT JOIN boat_messages bm ON bm.id  = h.message_id
         LEFT JOIN users         mu ON mu.id  = h.to_user_id
         WHERE h.boat_id = $1
         ORDER BY h.hopped_at ASC`,
        [req.params.id],
      );

      // Lançamento = ponto 1 (mesma convenção da rota /boats/:id/route)
      const { rows: fm } = await pool.query(
        `SELECT bm.country_code, bm.content, c.name_pt
         FROM boat_messages bm
         LEFT JOIN countries c ON c.code = bm.country_code
         WHERE bm.boat_id = $1 ORDER BY bm.created_at ASC LIMIT 1`,
        [req.params.id],
      );
      if (fm.length) {
        hops.unshift({
          id: `launch-${req.params.id}`,
          country_code: fm[0].country_code,
          country_name: fm[0].name_pt,
          hopped_at: boatRows[0].created_at,
          message: fm[0].content,
          author_email: boatRows[0].creator_email,
        });
      }

      return reply.send({ boat: boatRows[0], hops });
    },
  );

  // ── POST /admin/espiar/:id ─────────────────────────────────────────────────
  /**
   * Entrar na visão de um usuário. SOMENTE LEITURA.
   *
   * Por que não existe "senha mestra": ela seria um segundo segredo que abre
   * todas as contas, teria que trafegar a cada uso e — o pior — não diz QUEM a
   * usou. Aqui a credencial é a mesma do painel, que já é do administrador; o
   * que sai daqui é um token curto, marcado e registrado.
   *
   * Três coisas separam este token de um login normal:
   *
   *   `espiando: true`   o preHandler em index.ts recusa qualquer método que
   *                      não seja GET. Esconder botão na tela não é leitura;
   *                      leitura é o servidor recusar a escrita.
   *   sem `role`         mesmo espiando a conta de outro administrador, o
   *                      painel continua fechado — não dá para escalar por aqui.
   *   `expiresIn: 30m`   nenhum outro token do Adrift expira (achado 3 da
   *                      auditoria). Este precisa: chave que abre conta alheia
   *                      e vale para sempre é a pior versão daquele bug.
   */
  app.post<{ Params: { id: string } }>(
    '/admin/espiar/:id',
    async (req, reply) => {
      const adminId = (req as any).user?.id;
      const alvo = req.params.id;

      const { rows } = await pool.query(
        `SELECT id, email, country_code FROM users WHERE id = $1`,
        [alvo],
      );
      if (!rows.length) return reply.code(404).send({ error: 'usuário não encontrado' });
      const u = rows[0];

      // O registro vem ANTES do token: se gravar falhar, ninguém entra. Espiada
      // sem rastro é justamente o que este desenho não quer permitir.
      await pool.query(
        `INSERT INTO impersonation_log (admin_id, target_id, target_email, ip)
         VALUES ($1, $2, $3, $4)`,
        [adminId, u.id, u.email, req.ip],
      );

      const token = app.jwt.sign(
        { id: u.id, email: u.email, country: u.country_code, espiando: true, porAdmin: adminId },
        { expiresIn: '30m' },
      );

      console.log(`[espiada] admin ${adminId} entrou na visão de ${u.email}`);
      return reply.send({
        token,
        user: { id: u.id, email: u.email, country: u.country_code },
        expiraEmSeg: 30 * 60,
      });
    },
  );

  // ── GET /admin/espiadas ────────────────────────────────────────────────────
  // O histórico, legível pelo próprio painel: de nada adianta registrar se
  // ninguém consegue ler depois.
  app.get<{ Querystring: { limit?: string } }>(
    '/admin/espiadas',
    async (req, reply) => {
      const limit = Math.min(parseInt(req.query.limit ?? '50', 10) || 50, 200);
      const { rows } = await pool.query(
        `SELECT l.created_at, l.target_email, l.ip, a.email AS admin_email
           FROM impersonation_log l
           JOIN users a ON a.id = l.admin_id
          ORDER BY l.created_at DESC
          LIMIT $1`,
        [limit],
      );
      return reply.send({ espiadas: rows });
    },
  );
}
