CREATE INDEX IF NOT EXISTS idx_store_cldmv_digby_ext_zones_zone_key_c125efc849cfc05c ON store__records (json_extract(data,'$.key'), id) WHERE owner = '@cldmv/digby-ext-zones' AND record_type = 'zone';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_store_cldmv_digby_ext_zones_rrset_key_1a1fc97b3662550e ON store__records (json_extract(data,'$.key'), id) WHERE owner = '@cldmv/digby-ext-zones' AND record_type = 'rrset';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_store_cldmv_digby_ext_zones_rrset_owner_806669f2521fd8e2 ON store__records (json_extract(data,'$.owner'), id) WHERE owner = '@cldmv/digby-ext-zones' AND record_type = 'rrset';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_store_cldmv_digby_ext_zones_rrset_zone_010c514d5f5c5e13 ON store__records (json_extract(data,'$.zone'), id) WHERE owner = '@cldmv/digby-ext-zones' AND record_type = 'rrset';
