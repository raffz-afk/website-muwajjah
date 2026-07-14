create table if not exists musyrif_profiles (
  id text primary key,
  nama text not null,
  kelas text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists face_descriptors (
  id text primary key references musyrif_profiles(id) on delete cascade,
  descs jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists attendance_logs (
  id bigint generated always as identity primary key,
  musyrif_id text references musyrif_profiles(id) on delete set null,
  tanggal date not null,
  jam time not null,
  nama text not null,
  kelas text not null default '',
  status text not null default 'Hadir',
  created_at timestamptz not null default now()
);

create index if not exists attendance_logs_tanggal_idx on attendance_logs (tanggal desc);
create index if not exists attendance_logs_nama_idx on attendance_logs (nama);

create table if not exists app_settings (
  key text primary key,
  value jsonb not null
);

insert into app_settings (key, value)
values
  ('absen_start', '"17:00"'::jsonb),
  ('absen_end', '"17:30"'::jsonb),
  ('lan_prefix_whitelist', '[]'::jsonb)
on conflict (key) do nothing;
