"""Small, bounded-reach terrain-detail learner trained directly on DEMs.

This experimental approach learns a correction from real terrain rather than
optimizing a landscape-evolution model against one game site. It does not
solve drainage, own water, or certify out-of-distribution game terrain.
"""
import numpy as np
from scipy.ndimage import gaussian_filter
from numpy.lib.stride_tricks import sliding_window_view


def features(height, wet, *, sigma=4., radius=3):
    h=np.asarray(height,dtype=float);water=np.asarray(wet)
    if (h.ndim!=2 or min(h.shape)<2*radius+3 or water.shape!=h.shape or water.dtype.kind!='b' or
        not np.isfinite(h).all() or not np.isfinite(sigma) or sigma<=0 or not isinstance(radius,int) or radius<1):
        raise ValueError('invalid height field, water mask or feature reach')
    land=(~water).astype(float)
    weight=gaussian_filter(land,sigma,mode='nearest',truncate=3.)
    numerator=gaussian_filter(h*land,sigma,mode='nearest',truncate=3.)
    coarse=np.divide(numerator,weight,out=h.copy(),where=weight>1e-12)
    pad=np.pad(coarse,radius,mode='edge')
    neighborhood=sliding_window_view(pad,(2*radius+1,2*radius+1))
    vectors=neighborhood.reshape(*h.shape,-1)-coarse[:,:,None]
    return coarse,vectors


def fit(examples, *, hidden=96, ridge_per_sample=.001, seed=8217):
    """Fit random nonlinear features and a linear control to given land samples."""
    if not examples or not isinstance(hidden,int) or hidden<1 or not np.isfinite(ridge_per_sample) or ridge_per_sample<=0:
        raise ValueError('invalid training settings')
    n=0;total=None;squared=None
    for x,y in examples:
        x=np.asarray(x,dtype=float);y=np.asarray(y,dtype=float)
        if x.ndim!=2 or y.shape!=(len(x),) or not len(x) or not np.isfinite(x).all() or not np.isfinite(y).all():
            raise ValueError('invalid training examples')
        if total is None:total=np.zeros(x.shape[1]);squared=np.zeros(x.shape[1])
        if x.shape[1]!=len(total):raise ValueError('feature dimensions differ')
        total+=x.sum(axis=0);squared+=(x*x).sum(axis=0);n+=len(x)
    mean=total/n;scale=np.sqrt(np.maximum(squared/n-mean**2,0.));scale[scale<1e-6]=1.
    rng=np.random.default_rng(seed);weights=rng.normal(size=(len(mean),hidden))/np.sqrt(len(mean))
    bias=rng.uniform(-.5,.5,size=hidden)
    zero=np.clip(-mean/scale,-5.,5.);zero_hidden=np.tanh(zero@weights+bias)
    nonlinear_gram=np.zeros((hidden,hidden));nonlinear_rhs=np.zeros(hidden)
    linear_gram=np.zeros((len(mean),len(mean)));linear_rhs=np.zeros(len(mean))
    for x,y in examples:
        x=np.clip((x-mean)/scale,-5.,5.)
        # A completely flat input has exactly zero detail, regardless of
        # the training-set average or fitted coefficients.
        a=np.tanh(x@weights+bias)-zero_hidden
        b=x-zero
        nonlinear_gram+=a.T@a;nonlinear_rhs+=a.T@y
        linear_gram+=b.T@b;linear_rhs+=b.T@y
    for matrix in (nonlinear_gram,linear_gram):
        matrix.flat[::len(matrix)+1]+=ridge_per_sample*n
    nonlinear=np.linalg.solve(nonlinear_gram,nonlinear_rhs)
    linear=np.linalg.solve(linear_gram,linear_rhs)
    return {'mean':mean,'scale':scale,'weights':weights,'bias':bias,'nonlinear':nonlinear,'linear':linear,'samples':n}


def predict(model, vectors, *, nonlinear=True):
    shape=vectors.shape[:-1];x=np.asarray(vectors,dtype=float).reshape(-1,vectors.shape[-1])
    if x.shape[1]!=len(model['mean']) or not np.isfinite(x).all():raise ValueError('invalid prediction features')
    x=np.clip((x-model['mean'])/model['scale'],-5.,5.)
    zero=np.clip(-model['mean']/model['scale'],-5.,5.)
    if nonlinear:
        coefficients=model['nonlinear']
        out=(np.tanh(x@model['weights']+model['bias'])-np.tanh(zero@model['weights']+model['bias']))@coefficients
    else:
        coefficients=model['linear'];out=(x-zero)@coefficients
    return out.reshape(shape)


def rotated_prediction(model, height, wet, *, nonlinear=True):
    """Average four orientations for a rotation-equivariant prediction."""
    h=np.asarray(height);water=np.asarray(wet);out=np.zeros(h.shape,dtype=float)
    for k in range(4):
        _,x=features(np.rot90(h,k),np.rot90(water,k))
        out+=np.rot90(predict(model,x,nonlinear=nonlinear),-k)
    return out/4.
