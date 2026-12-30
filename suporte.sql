-- Fine Gestor: aba Suporte do painel, respostas dentro do programa e registro dos atendimentos.
-- Supabase → SQL Editor → New query → cole tudo → Run. Pode rodar mais de uma vez. Não apaga nada.
-- Substitui o arquivo antigo supabase-suporte-admin.sql (já inclui tudo o que ele fazia).

-- 1) confere se este é o projeto do Fine Gestor; se não for, para aqui sem mudar nada
do $$ begin
  if to_regclass('public.licenses') is null or to_regprocedure('public.is_admin()') is null then
    raise exception 'PROJETO ERRADO: este banco não é o do Fine Gestor. Troque de projeto no alto da tela do Supabase (o certo tem o código iqwykbjsidflmidbgvhz) e rode de novo. Nada foi alterado.';
  end if;
end $$;

-- 2) cria a tabela dos chamados, se ainda não existir
create table if not exists public.support_tickets (
  id bigint generated always as identity primary key,
  ref text not null,
  user_id uuid references auth.users (id) on delete cascade,
  email text,
  assunto text not null,
  mensagem text not null,
  created_at timestamptz not null default now()
);
create index if not exists support_tickets_user_idx on public.support_tickets (user_id, created_at desc);
revoke all on public.support_tickets from anon;

-- 3) respostas e regras de acesso
alter table public.support_tickets add column if not exists atendido_em timestamptz;
alter table public.support_tickets add column if not exists respostas jsonb not null default '[]'::jsonb;
alter table public.support_tickets enable row level security;

grant select on public.support_tickets to authenticated;
grant update (atendido_em) on public.support_tickets to authenticated;
grant select, insert, update on public.support_tickets to service_role;

-- o administrador lê tudo e marca como atendido
drop policy if exists admin_le_chamados on public.support_tickets;
create policy admin_le_chamados on public.support_tickets
  for select to authenticated using (public.is_admin());
drop policy if exists admin_atende_chamados on public.support_tickets;
create policy admin_atende_chamados on public.support_tickets
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- cada cliente lê só os chamados que ele mesmo abriu (é assim que a resposta aparece no programa)
drop policy if exists cliente_le_seus_chamados on public.support_tickets;
create policy cliente_le_seus_chamados on public.support_tickets
  for select to authenticated using (user_id = auth.uid());

-- 4) registro dos atendimentos finalizados: data, solução e se foi resolvido. Só o administrador vê.
do $$ begin
  execute format('create table if not exists public.support_registros (
    id bigint generated always as identity primary key,
    ticket_id %s not null references public.support_tickets (id) on delete cascade,
    finalizado_em timestamptz not null default now(),
    resolvido boolean not null,
    solucao text not null check (length(trim(solucao)) between 1 and 2000),
    reaberto_em timestamptz
  )', (select format_type(atttypid, atttypmod) from pg_attribute where attrelid = 'public.support_tickets'::regclass and attname = 'id'));
end $$;
create index if not exists support_registros_ticket_idx on public.support_registros (ticket_id);
alter table public.support_registros enable row level security;
revoke all on public.support_registros from anon;
grant select, insert, update on public.support_registros to authenticated;
grant select, insert, update, delete on public.support_registros to service_role;
drop policy if exists admin_registros on public.support_registros;
create policy admin_registros on public.support_registros
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- finalizar e reabrir mudam o chamado e o registro juntos: ou grava tudo, ou nada
create or replace function public.finalizar_chamado(p_id text, p_resolvido boolean, p_solucao text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.support_tickets set atendido_em = coalesce(atendido_em, now()) where id::text = p_id;
  if not found then raise exception 'chamado não encontrado'; end if;
  insert into public.support_registros (ticket_id, finalizado_em, resolvido, solucao)
    select id, atendido_em, p_resolvido, trim(p_solucao) from public.support_tickets where id::text = p_id;
end $$;
create or replace function public.reabrir_chamado(p_id text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.support_tickets set atendido_em = null where id::text = p_id;
  if not found then raise exception 'chamado não encontrado'; end if;
  update public.support_registros set reaberto_em = now() where ticket_id::text = p_id and reaberto_em is null;
end $$;
revoke all on function public.finalizar_chamado(text, boolean, text), public.reabrir_chamado(text) from public, anon;
grant execute on function public.finalizar_chamado(text, boolean, text), public.reabrir_chamado(text) to authenticated;

notify pgrst, 'reload schema';

-- Conferência: deve mostrar quatro regras: "admin_atende_chamados", "admin_le_chamados", "admin_registros" e "cliente_le_seus_chamados"
select policyname as regra, cmd as permite from pg_policies
where schemaname = 'public' and tablename in ('support_tickets', 'support_registros') order by 1;
