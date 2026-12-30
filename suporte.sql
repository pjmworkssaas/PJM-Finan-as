-- Fine Gestor: aba Suporte do painel e respostas dentro do programa.
-- Supabase → SQL Editor → New query → cole tudo → Run. Pode rodar mais de uma vez. Não apaga nada.
-- Substitui o arquivo antigo supabase-suporte-admin.sql (já inclui tudo o que ele fazia).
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
