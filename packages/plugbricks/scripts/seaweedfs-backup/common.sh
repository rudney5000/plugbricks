# What a bucket's backup and restore share (D59, stage 6). Run inside the SeaweedFS image, with its own tools only: sh, curl, awk and
# sed. $1 is the bucket (the consumer's name); the administrator's keys and the S3 address come from the environment, the service's
# own, or the backup job's (backup.job.env). The keys go to curl in a private file, never on a command line.
set -eu
umask 077
export LC_ALL=C
B=$1
EP=$(printenv AWS_ENDPOINT_URL_S3 || echo http://127.0.0.1:8333)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:us-east-1:s3"\nheader = "x-amz-content-sha256: UNSIGNED-PAYLOAD"\nsilent\nshow-error\nfail\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" >"$dir/curl"
c() { curl -K "$dir/curl" "$@"; }
die() { echo "$mode: $1" >&2; exit 1; }
# A name as the listing writes it (XML text) as it goes in a URL: the entities read, then every byte but letters, digits and . _ ~ / -
# written as %XX. Nothing at all when the name holds an entity above 127 (a character that was not valid UTF-8), which a backup cannot carry.
enc() {
  awk 'BEGIN{for(i=0;i<256;i++)o[sprintf("%c",i)]=i; e["&lt;"]=60;e["&gt;"]=62;e["&quot;"]=34;e["&apos;"]=39;e["&amp;"]=38}
  {n=length($0);r="";i=1
   while(i<=n){ch=substr($0,i,1)
     if(ch=="&"){j=index(substr($0,i),";");t=substr($0,i,j);v=-1
       if(t in e)v=e[t]
       else if(t~/^&#x[0-9A-Fa-f]+;$/){v=0;h=toupper(substr(t,4,length(t)-4));for(k=1;k<=length(h);k++)v=v*16+index("0123456789ABCDEF",substr(h,k,1))-1}
       else if(t~/^&#[0-9]+;$/)v=substr(t,3,length(t)-3)+0
       if(v<0||v>127)exit 3
       r=r sprintf("%%%02X",v);i+=j;continue}
     if(ch~/[A-Za-z0-9._~\/-]/)r=r ch;else r=r sprintf("%%%02X",o[ch])
     i++}
   print r}'
}
unxml() { sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'; }
tab=$(printf '\t')
n=0
# Every object of the bucket, a page of the listing at a time: calls "$1 <size> <encoded name>" for each.
each() {
  tok=
  while :; do
    if [ -n "$tok" ]; then c -G "$EP/$B" --data-urlencode list-type=2 --data-urlencode "continuation-token=$tok" >"$dir/page"; else c -G "$EP/$B" --data-urlencode list-type=2 >"$dir/page"; fi
    { tr -d '\n' <"$dir/page"; echo; } | sed 's/<Contents>/\n&/g' | sed -n 's|^<Contents>.*<Key>\([^<]*\)</Key>.*<Size>\([0-9]*\)</Size>.*|\2\t\1|p' >"$dir/keys"
    # Tab separates the size from the name: a name cannot hold one as it is, the listing writes it &#x9;, and read keeps a space at either end.
    while IFS=$tab read -r size key; do
      name=$(printf '%s' "$key" | enc)
      [ -n "$name" ] || die "an object name holds a character that a backup does not carry"
      "$1" "$size" "$name"
    done <"$dir/keys"
    grep -q '<IsTruncated>true</IsTruncated>' "$dir/page" || break
    tok=$(sed -n 's|.*<NextContinuationToken>\([^<]*\)</NextContinuationToken>.*|\1|p' "$dir/page" | sed -e 's/&#34;/"/g' -e "s/&#39;/'/g" | unxml)
    case $tok in *'&#'*) die "a page of the listing ends on an object whose name holds a control character" ;; esac
    [ -n "$tok" ] || die "the listing says there is more and gives no way to ask for it"
  done
}
