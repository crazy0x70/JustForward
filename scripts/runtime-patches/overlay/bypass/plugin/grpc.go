package bypass

import (
	"context"

	"github.com/go-gost/core/bypass"
	"github.com/go-gost/x/internal/plugin"
)

type grpcPlugin struct{}

func NewGRPCPlugin(_ string, _ string, _ ...plugin.Option) bypass.Bypass { return &grpcPlugin{} }
func (*grpcPlugin) Contains(context.Context, string, string, ...bypass.Option) bool { return false }
func (*grpcPlugin) IsWhitelist() bool                                               { return false }
func (*grpcPlugin) Close() error                                                    { return nil }
