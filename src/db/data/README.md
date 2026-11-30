# Region dataset

`regions.txt` contains one record per line: `code|name`.

Source: [cahyadsn/wilayah](https://github.com/cahyadsn/wilayah) `db/wilayah.sql`, MIT licensed, based on **Kepmendagri No. 300.2.2-2430 Tahun 2025**.

Snapshot: 91,599 records — 38 provinces, 514 regencies/cities, 7,285 districts, 83,762 villages/kelurahan.

Level and parent code are derived from the dotted code:

- `PP` → level 1 (provinsi), no parent
- `PP.KK` → level 2 (kabupaten/kota), parent `PP`
- `PP.KK.CC` → level 3 (kecamatan), parent `PP.KK`
- `PP.KK.CC.VVVV` → level 4 (kelurahan/desa), parent `PP.KK.CC`

The official coding stops at level 4. Lower units (dusun/banjar/lingkungan, RW, RT) have no authoritative national dataset and are not stored in `regions` (capture them in free-text address fields if needed). The `/v1/regions` API is strictly read-only.

To refresh the snapshot, replace this file from the upstream MIT dataset and re-run `bun run db:seed:regions`; the seeder is idempotent.
