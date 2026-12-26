-- Fine Gestor: ligação com a Central PJM (administrador principal).
-- Supabase → SQL Editor → cole tudo → Run. Só cria duas tabelas novas; pode rodar mais de uma vez.
create table if not exists public.central_conexao (
  id integer primary key check (id = 1),
  codigo_hash text,
  codigo_expira bigint,
  chave text,
  central text,
  conectado_em timestamptz
);
create table if not exists public.central_pedidos (
  id text primary key,
  em bigint not null
);
-- só o servidor (service_role) acessa; clientes e visitantes não leem nem gravam
alter table public.central_conexao enable row level security;
alter table public.central_pedidos enable row level security;
revoke all on public.central_conexao, public.central_pedidos from public, anon, authenticated;
grant select, insert, update, delete on public.central_conexao, public.central_pedidos to service_role;
notify pgrst, 'reload schema';
