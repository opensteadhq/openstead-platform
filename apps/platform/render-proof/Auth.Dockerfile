FROM supabase/gotrue:v2.200.0
CMD ["/bin/sh", "-c", "export GOTRUE_JWT_SECRET=\"$JWT_SECRET\"; exec /usr/local/bin/auth"]
