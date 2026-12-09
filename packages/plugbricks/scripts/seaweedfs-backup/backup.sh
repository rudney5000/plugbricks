# A bucket on the standard output: for each object a line "<size> <name> <content type>" (the name written as in a URL, the type "-"
# when it has none), its bytes, a line feed; then "end <number of objects>".
send() {
  type=$(c -I "$EP/$B/$2" | sed -n 's/^[Cc]ontent-[Tt]ype: *\(.*\)\r$/\1/p' | head -n 1)
  printf '%s %s %s\n' "$1" "$2" "$type" | sed 's/ $/ -/'
  c "$EP/$B/$2"
  printf '\n'
  n=$((n + 1))
}
each send
printf 'end %s\n' "$n"
