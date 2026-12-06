-- Distributed reads inherit the initiating server's block size and thread count.
-- Bound both on the dedicated reader to limit concurrent wide JSON payload reads.
ALTER USER identity_reader SETTINGS readonly=2 CONST, max_rows_to_read=10000000, max_bytes_to_read=4294967296, max_block_size=512 MAX 512, max_threads=2 MAX 2;
