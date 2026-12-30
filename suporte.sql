-- Fine Gestor: aba Suporte do painel e respostas dentro do programa.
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

notify pgrst, 'reload schema';

-- Conferência: deve mostrar três regras, "admin_atende_chamados", "admin_le_chamados" e "cliente_le_seus_chamados"
select policyname as regra, cmd as permite from pg_policies
where schemaname = 'public' and tablename = 'support_tickets' order by 1;
