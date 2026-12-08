#!/bin/sh
# Provision task for the "mysql" capability: one database and one user per consumer, the user limited to its own database.
# Idempotent: safe to run on every start. Creates what is missing, sets the user's password to the current secret, never
# drops anything.
#
# Inputs (from plugin.json provides.mysql.provision.env):
#   MYSQL_HOST, MYSQL_TCP_PORT, MYSQL_PWD   the server and its administrator, read by the client itself (never a command line)
#   APP_USER, APP_DATABASE                  the consumer's user and database, named like the consumer
#   APP_PASSWORD                            the consumer's password
set -eu

: "${MYSQL_HOST:?MYSQL_HOST is required}"
: "${MYSQL_PWD:?MYSQL_PWD is required}"
: "${APP_USER:?APP_USER is required}"
: "${APP_DATABASE:?APP_DATABASE is required}"
: "${APP_PASSWORD:?APP_PASSWORD is required}"

# A consumer is named with lower-case letters, digits and dashes (a brick's name). Anything else is not put in a statement:
# a name with a "_" or a "%" would also be a pattern in a GRANT.
case "$APP_USER$APP_DATABASE" in
  *[!a-z0-9-]*)
    echo "create-database: the names of a user and of a database are lower-case letters, digits and dashes" >&2
    exit 1
    ;;
esac

# The password is quoted for a string of SQL: a backslash and a quote are doubled.
quoted=$(printf %s "$APP_PASSWORD" | sed -e 's/\\/\\\\/g' -e "s/'/''/g")

tries=0
until mariadb --user=root -e 'SELECT 1' >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then
    echo "create-database: mariadb at $MYSQL_HOST not ready after 30s" >&2
    exit 1
  fi
  sleep 1
done

mariadb --user=root <<SQL
CREATE DATABASE IF NOT EXISTS \`$APP_DATABASE\`;
CREATE USER IF NOT EXISTS '$APP_USER'@'%' IDENTIFIED BY '$quoted';
ALTER USER '$APP_USER'@'%' IDENTIFIED BY '$quoted';
GRANT ALL PRIVILEGES ON \`$APP_DATABASE\`.* TO '$APP_USER'@'%';
SQL

echo "create-database: user \"$APP_USER\" and database \"$APP_DATABASE\" ready"
