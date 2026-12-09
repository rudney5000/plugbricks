# What backup wrote, put back: the bucket's objects are deleted first (the bucket is what the backup holds, no more), then each one is
# written again. The backup is read to its "end" line, which must name as many objects as were read.
drop() { c -X DELETE "$EP/$B/$2" >/dev/null; }
each drop
n=0
seen=
while IFS=' ' read -r size name type; do
  if [ "$size" = end ]; then
    [ "$name" = "$n" ] || die "the backup holds $n objects and says $name"
    seen=yes
    break
  fi
  # Exactly $size bytes: a block of 1 MiB at a time, then the rest. (head -c would read ahead into the next object.)
  { dd bs=1048576 count=$((size / 1048576)) iflag=fullblock 2>/dev/null; r=$((size % 1048576)); [ "$r" -eq 0 ] || dd bs=$r count=1 iflag=fullblock 2>/dev/null; } |
    if [ "$type" = - ]; then c -T - "$EP/$B/$name" >/dev/null; else c -T - -H "Content-Type: $type" "$EP/$B/$name" >/dev/null; fi
  IFS= read -r _
  n=$((n + 1))
done
[ -n "$seen" ] || die "the backup stops before its end"
